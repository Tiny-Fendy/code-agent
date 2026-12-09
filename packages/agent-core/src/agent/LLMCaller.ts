/**
 * LLM 调用器：一次思考阶段的完整流式往返 + 错误九分类重试
 *
 * 职责边界：
 * - provider 负责把传输/协议错误翻译成九类 kind；
 * - 本层决定是否自动重试、退避多久，并把「正在重试」作为 llm_retry 事件暴露；
 * - 重试耗尽后的最终结论交给 ReActLoop 组装成 llmFailed 终局。
 */

import type { AgentConfig, AgentEvent, ChatMessage, Logger } from '../types.js';
import {
  LLMEventType,
  type LLMProvider,
  type LLMRequest,
} from '../llm/LLMProvider.js';
import type { ContextManager } from '../context/ContextManager.js';
import type { ToolManager } from '../tools/ToolManager.js';
import { ABORTED, raceAbort } from '../tools/support/abort.js';
import type { ErrorKind, LLMErrorData } from '../errors/kinds.js';
import { AgentEvents } from './AgentEvents.js';
import { normalizeDanglingToolCalls } from './normalizeDanglingToolCalls.js';

/** 429 / 5xx / network 的最大自动重试次数 */
const MAX_RETRIES = 3;
/** 退避基数：1s / 2s / 4s，叠加 0~250ms 抖动 */
const BACKOFF_MS = [1000, 2000, 4000];
const JITTER_MS = 250;
/** 流断裂 / 输出解析失败只重试一次 */
const MAX_SINGLE_RETRIES = 1;

/** 重试耗尽后，用户手动重试是否有意义（贯通到 UI） */
const USER_RETRYABLE: Record<ErrorKind, boolean> = {
  auth: false,
  rate_limit: true,
  server: true,
  network: true,
  bad_request: false,
  context_limit: false,
  stream_broken: true,
  invalid_output: true,
  aborted: false,
};

/** 一次思考阶段的结果：完整消息、中断时的部分文本，或分类后的错误 */
export interface LLMCallResult {
  message: ChatMessage | null;
  error?: string;
  kind?: ErrorKind;
  retryable?: boolean;
  attempts?: number;
  hint?: string;
  /** 流式阶段已产出的文本（中断固化 / 重试时 UI 丢弃需要） */
  partialText?: string;
}

export interface LLMCallerDeps {
  /** 每次取当前 Provider（测试替身可在构造后注入） */
  getProvider(): LLMProvider;
  getConfig(): AgentConfig;
  contextManager: ContextManager;
  toolManager: ToolManager;
  logger: Logger;
  isAborted(): boolean;
  getSignal(): AbortSignal | undefined;
  /** 记录在途请求，abort() 时立即断流；结束置 null */
  setCurrentRequest(request: LLMRequest | null): void;
  /** 上下文超限时强制压缩一次；返回是否成功应用 */
  forceCompact(): AsyncGenerator<AgentEvent, boolean, unknown>;
  retry: {
    sleep(ms: number): Promise<void>;
    random(): number;
  };
}

/** 单次尝试的原始结果（未套用重试策略） */
interface AttemptResult {
  message: ChatMessage | null;
  error?: LLMErrorData;
  partialText: string;
}

interface RetryPlan {
  retry: boolean;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
}

export class LLMCaller {
  constructor(private readonly deps: LLMCallerDeps) {}

  /**
   * 一次思考阶段
   *
   * @param step 第几步思考（从 1 开始），写入本次所有 LLM 事件坐标
   */
  async *call(step = 1): AsyncGenerator<AgentEvent, LLMCallResult, unknown> {
    let attempts = 0;
    let contextRetried = false;
    const singleRetried = new Map<ErrorKind, number>();

    while (true) {
      if (this.deps.isAborted()) {
        return { message: null, attempts };
      }
      attempts++;

      const outcome = yield* this.attempt(step, attempts);

      if (outcome.message || this.deps.isAborted()) {
        return {
          message: outcome.message,
          attempts,
          partialText: outcome.partialText,
        };
      }

      const info: LLMErrorData = outcome.error ?? {
        message: 'LLM 响应异常结束（无完整消息）',
        kind: 'stream_broken',
        retryable: true,
        hint: '输出流意外结束',
      };
      const kind: ErrorKind = info.kind ?? 'stream_broken';
      const plan = this.planRetry(kind, info, attempts, contextRetried, singleRetried);

      if (!plan.retry) {
        return {
          message: null,
          error: info.message,
          kind,
          retryable: USER_RETRYABLE[kind],
          attempts,
          hint: info.hint,
          partialText: outcome.partialText,
        };
      }

      // 上下文超限：先压缩一次，压不下去就不再空转重试
      if (kind === 'context_limit') {
        contextRetried = true;
        this.deps.logger.warn('上下文超限，尝试压缩后重试');
        const compacted = yield* this.deps.forceCompact();
        if (!compacted) {
          return {
            message: null,
            error: info.message,
            kind,
            retryable: false,
            attempts,
            hint: '上下文超出模型窗口，压缩后仍无法继续，请新开会话',
            partialText: outcome.partialText,
          };
        }
      } else if (kind === 'stream_broken' || kind === 'invalid_output') {
        singleRetried.set(kind, (singleRetried.get(kind) ?? 0) + 1);
      }

      yield AgentEvents.llmRetry({
        kind,
        step,
        attempt: plan.attempt,
        maxAttempts: plan.maxAttempts,
        delayMs: plan.delayMs,
        message: info.hint ?? info.message,
      });

      if (plan.delayMs > 0) {
        const slept = await raceAbort(this.deps.retry.sleep(plan.delayMs), this.deps.getSignal());
        if (slept === ABORTED || this.deps.isAborted()) {
          return { message: null, attempts };
        }
      }
    }
  }

  /** 单次请求：增量透传，收口为完整消息 / 分类错误 / 中断时的部分文本 */
  private async *attempt(
    step: number,
    attemptIndex: number,
  ): AsyncGenerator<AgentEvent, AttemptResult, unknown> {
    const { contextManager, toolManager, logger } = this.deps;
    const config = this.deps.getConfig();
    // 请求副本：悬空 tool_calls 在这里补齐，存储历史保持不变
    const normalized = normalizeDanglingToolCalls(contextManager.getMessages());
    const messages = normalized.messages;
    if (normalized.filled.length > 0) {
      logger.warn('为悬空工具调用补齐结果', {
        count: normalized.filled.length,
        tools: normalized.filled.map((item) => item.toolName),
      });
    }
    const tools = toolManager.getDefinitions();

    logger.info('LLM 请求', {
      model: config.model,
      messages: messages.length,
      tokens: contextManager.getTokenCount(),
      tools: tools.length,
    });
    logger.debug('LLM 请求原文', { messages, tools });

    const startAt = Date.now();
    const request = this.deps.getProvider().chat({
      model: config.model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
    });
    this.deps.setCurrentRequest(request);

    let completeMessage: ChatMessage | null = null;
    let partialText = '';

    try {
      for await (const event of request.events) {
        if (this.deps.isAborted()) break;

        switch (event.type) {
          case LLMEventType.TextDelta:
            partialText += event.data.delta as string;
            yield AgentEvents.textDelta(event.data.delta as string, {
              step,
              attempt: attemptIndex,
            });
            break;

          case LLMEventType.ToolCallDelta:
            // 工具调用的增量也透传给 UI（可以实时展示）
            yield AgentEvents.toolCallDelta(event.data.toolCalls, {
              step,
              attempt: attemptIndex,
            });
            break;

          case LLMEventType.MessageComplete:
            completeMessage = event.data.message as ChatMessage;
            break;

          case LLMEventType.Error:
            // LLM 失败不向外 yield 事件，原因随返回值带出
            logger.error('LLM 调用失败', { error: event.data.message as string });
            return {
              message: null,
              error: event.data as LLMErrorData,
              partialText,
            };
        }
      }
    } finally {
      this.deps.setCurrentRequest(null);
    }

    if (completeMessage) {
      logger.info('LLM 响应', {
        durationMs: Date.now() - startAt,
        contentLength: completeMessage.content.length,
        toolCalls: completeMessage.toolCalls?.length ?? 0,
      });
      logger.debug('LLM 响应原文', { message: completeMessage });
    }

    return { message: completeMessage, partialText };
  }

  /** 重试策略：九类错误各自的自动重试预算与退避 */
  private planRetry(
    kind: ErrorKind,
    info: LLMErrorData,
    attempts: number,
    contextRetried: boolean,
    singleRetried: Map<ErrorKind, number>,
  ): RetryPlan {
    const noRetry: RetryPlan = { retry: false, attempt: 0, maxAttempts: 0, delayMs: 0 };

    switch (kind) {
      case 'auth':
      case 'bad_request':
      case 'aborted':
        return noRetry;

      case 'context_limit':
        return contextRetried
          ? noRetry
          : { retry: true, attempt: 1, maxAttempts: 1, delayMs: 0 };

      case 'stream_broken':
      case 'invalid_output': {
        const used = singleRetried.get(kind) ?? 0;
        return used < MAX_SINGLE_RETRIES
          ? { retry: true, attempt: used + 1, maxAttempts: MAX_SINGLE_RETRIES, delayMs: 0 }
          : noRetry;
      }

      case 'rate_limit':
      case 'server':
      case 'network': {
        // provider 明确标注不可重试（如总时长超限）时尊重其判断
        if (info.retryable === false) return noRetry;
        if (attempts > MAX_RETRIES) return noRetry;
        return {
          retry: true,
          attempt: attempts,
          maxAttempts: MAX_RETRIES,
          delayMs: this.backoffMs(attempts),
        };
      }
    }
  }

  /** 退避：1s / 2s / 4s + 抖动 */
  private backoffMs(attempt: number): number {
    const base = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)];
    return base + Math.floor(this.deps.retry.random() * JITTER_MS);
  }
}
