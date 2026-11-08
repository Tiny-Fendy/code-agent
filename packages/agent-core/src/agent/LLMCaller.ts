/**
 * LLM 调用器：一次思考阶段的完整流式往返
 *
 * 只负责「请求 → 增量转发 → 完整消息 / 错误」，
 * 不做循环控制，也不决定任务终局；重试策略在第四期接入本层。
 */

import type { AgentConfig, AgentEvent, ChatMessage, Logger } from '../types.js';
import {
  LLMEventType,
  type LLMProvider,
  type LLMRequest,
} from '../llm/LLMProvider.js';
import type { ContextManager } from '../context/ContextManager.js';
import type { ToolManager } from '../tools/ToolManager.js';
import { AgentEvents } from './AgentEvents.js';

/** 一次思考阶段的结果：完整消息或人类可读错误 */
export interface LLMCallResult {
  message: ChatMessage | null;
  error?: string;
}

export interface LLMCallerDeps {
  /** 每次取当前 Provider（测试替身可在构造后注入） */
  getProvider(): LLMProvider;
  getConfig(): AgentConfig;
  contextManager: ContextManager;
  toolManager: ToolManager;
  logger: Logger;
  isAborted(): boolean;
  /** 记录在途请求，abort() 时立即断流；结束置 null */
  setCurrentRequest(request: LLMRequest | null): void;
}

export class LLMCaller {
  constructor(private readonly deps: LLMCallerDeps) {}

  async *call(): AsyncGenerator<AgentEvent, LLMCallResult, unknown> {
    const { contextManager, toolManager, logger } = this.deps;
    const config = this.deps.getConfig();
    const messages = contextManager.getMessages();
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

    try {
      for await (const event of request.events) {
        if (this.deps.isAborted()) break;

        switch (event.type) {
          case LLMEventType.TextDelta:
            yield AgentEvents.textDelta(event.data.delta);
            break;

          case LLMEventType.ToolCallDelta:
            // 工具调用的增量也透传给 UI（可以实时展示）
            yield AgentEvents.toolCallDelta(event.data.toolCalls);
            break;

          case LLMEventType.MessageComplete:
            completeMessage = event.data.message;
            break;

          case LLMEventType.Error:
            // LLM 失败不向外 yield 事件，原因随返回值带出
            logger.error('LLM 调用失败', { error: event.data.message as string });
            return { message: null, error: event.data.message as string };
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

    return { message: completeMessage };
  }
}
