/**
 * 工具编排器：确认 → 开始 → 执行 → 结果 → 观察回灌 → finish 检测
 *
 * 中断语义也收敛在这里：未执行的 tool_call 必须补齐 tool 消息，
 * 否则 OpenAI 协议下同一会话的下一轮请求会因为缺少配对而失败。
 */

import type {
  AgentEvent,
  Logger,
  SendResult,
  ToolCall,
  ToolContext,
  ToolResult,
} from '../types.js';
import type { ContextManager } from '../context/ContextManager.js';
import type { ToolManager } from '../tools/ToolManager.js';
import { ABORTED, raceAbort } from '../tools/support/abort.js';
import { decideToolPolicy, toPolicyInput, type ToolPolicy } from '../tools/policy.js';
import { ToolEventBuilder } from './ToolEventBuilder.js';

/** 用户拒绝执行工具时回灌给 LLM 的结果 */
const DENIED_RESULT: ToolResult = {
  success: false,
  content: '',
  error: '用户拒绝了本次工具调用',
};

/** 权限策略拒绝：语义是「该工具不可用」，与用户主动拒绝区分 */
const POLICY_DENIED_RESULT: ToolResult = {
  success: false,
  content: '',
  error: '该工具已被权限策略禁用（deny 清单），未执行',
};

/**
 * 任务中断时未执行工具的结果
 *
 * 与 DENIED_RESULT（用户拒绝）区分：中断是任务终止，不会有下一轮思考，
 * 文案不得让模型误以为可以调整策略重试。
 */
const ABORTED_RESULT: ToolResult = {
  success: false,
  content: '',
  error: '任务已中断，工具未执行',
};

export interface ToolOrchestratorDeps {
  toolManager: ToolManager;
  contextManager: ContextManager;
  logger: Logger;
  isAborted(): boolean;
  /** 当前 run 的取消信号（确认 / ask_user 门控等待用） */
  getSignal(): AbortSignal | undefined;
  /** 高危工具确认回调；未注入时一律拒绝 */
  onConfirm?: (toolCall: ToolCall) => Promise<boolean>;
  /** 工具权限策略；缺省时按元数据走确认（第九期） */
  toolPolicy?: ToolPolicy;
  /** 执行工具时需要的宿主上下文 */
  getToolContext(): ToolContext;
}

export class ToolOrchestrator {
  constructor(private readonly deps: ToolOrchestratorDeps) {}

  /**
   * 执行单个工具调用的完整生命周期
   *
   * 返回 null 表示继续循环；返回 SendResult 表示任务结束（finished）。
   */
  async *execute(
    toolCall: ToolCall,
    step: number,
    answered: Set<string>,
  ): AsyncGenerator<AgentEvent, SendResult | null, unknown> {
    const { toolManager, contextManager, logger } = this.deps;
    const eventBuilder = new ToolEventBuilder(toolCall, toolManager.isDestructive(toolCall.name));

    // 权限策略先判：deny 直接拒绝（不发确认事件、不进入等待），allow 跳过确认，
    // ask 才按工具元数据决定是否需要用户确认（第九期 D-11.5 / D-11.6）
    const policyDecision = decideToolPolicy(
      this.deps.toolPolicy,
      toPolicyInput(toolManager.get(toolCall.name), toolCall.name),
      toolCall,
    );
    if (policyDecision === 'deny') {
      logger.warn('权限策略拒绝工具', { tool: toolCall.name });
      yield eventBuilder.result(POLICY_DENIED_RESULT);
      contextManager.addMessage({
        role: 'tool',
        content: `Error: ${POLICY_DENIED_RESULT.error}`,
        toolCallId: toolCall.id,
        name: toolCall.name,
      });
      answered.add(toolCall.id);
      return null;
    }

    // 高危工具：先请求用户确认，拒绝则跳过执行（仍需回灌 tool 消息，协议要求每个 tool_call 都有响应）
    if (policyDecision === 'ask' && toolManager.requiresConfirmation(toolCall.name)) {
      yield eventBuilder.confirm();
      logger.info('确认请求', { tool: toolCall.name });

      const confirmStartAt = Date.now();
      let approved = false;
      if (!this.deps.onConfirm) {
        // 安全默认：确认能力缺失时一律拒绝，绝不静默放行
        logger.warn('确认回调缺失，按拒绝处理', { tool: toolCall.name });
      } else {
        try {
          // 与 run 级取消信号 race：中止时立即收口，不依赖宿主把回调 settle 掉
          const decision = await raceAbort(
            this.deps.onConfirm(toolCall),
            this.deps.getSignal(),
          );
          if (decision === ABORTED) {
            logger.info('确认等待被中断', {
              tool: toolCall.name,
              durationMs: Date.now() - confirmStartAt,
            });
            return null;
          }
          approved = decision;
        } catch {
          logger.warn('确认回调异常，按拒绝处理', { tool: toolCall.name });
          approved = false;
        }
      }
      if (this.deps.isAborted()) {
        return null;
      }

      if (!approved) {
        logger.warn('确认拒绝', {
          tool: toolCall.name,
          durationMs: Date.now() - confirmStartAt,
        });
        yield eventBuilder.result(DENIED_RESULT);
        contextManager.addMessage({
          role: 'tool',
          content: `Error: ${DENIED_RESULT.error}`,
          toolCallId: toolCall.id,
          name: toolCall.name,
        });
        answered.add(toolCall.id);
        return null;
      }
      logger.info('确认通过', {
        tool: toolCall.name,
        durationMs: Date.now() - confirmStartAt,
      });
    }

    // 通知：开始执行工具
    yield eventBuilder.start();

    // 执行工具：与取消信号竞速，中断时立即向协议层收口
    const executeStartAt = Date.now();
    const execution = toolManager.execute(toolCall.name, toolCall.arguments, {
      ...this.deps.getToolContext(),
      toolCallId: toolCall.id,
    });
    // 自身已处理取消的工具（abortMode='self'）直接用其结果，不套外层竞速
    const selfAborting = toolManager.get(toolCall.name)?.abortMode === 'self';
    const raced = selfAborting
      ? await execution
      : await raceAbort(execution, this.deps.getSignal());

    if (raced === ABORTED || (!selfAborting && this.deps.isAborted())) {
      // 工具可能仍在后台运行：吞掉迟到结果，避免未处理拒绝
      void execution.catch(() => {});
      const interruptedResult: ToolResult = {
        success: false,
        content: '',
        error: '工具执行被中断（可能已产生副作用）',
        interrupted: true,
      };
      logger.warn('工具执行被中断', {
        tool: toolCall.name,
        durationMs: Date.now() - executeStartAt,
      });
      yield eventBuilder.result(interruptedResult);
      contextManager.addMessage({
        role: 'tool',
        content: `Error: ${interruptedResult.error}`,
        toolCallId: toolCall.id,
        name: toolCall.name,
      });
      answered.add(toolCall.id);
      return null;
    }

    const result = raced;
    logger.info('工具执行完成', {
      tool: toolCall.name,
      success: result.success,
      durationMs: Date.now() - executeStartAt,
    });

    // 通知：工具执行完成
    yield eventBuilder.result(result);

    // ---- 观察阶段：把工具结果回灌到上下文 ----
    contextManager.addMessage({
      role: 'tool',
      content: result.success ? result.content : `Error: ${result.error}`,
      toolCallId: toolCall.id,
      name: toolCall.name,
    });
    answered.add(toolCall.id);

    // ---- finish 检测：LLM 主动结束任务，不再进入下一轮 ----
    if (toolCall.name === 'finish' && result.success) {
      logger.info('finish 命中', { summary: result.content });
      return { status: 'finished', steps: step, summary: result.content };
    }

    return null;
  }

  /**
   * 中断收尾：为未回灌结果的 tool_call 补齐中断消息
   *
   * OpenAI 协议要求 assistant 声明的每个 tool_call 都有对应 tool 消息，
   * 中断若直接退出会留下缺口，导致同一会话的下一轮请求被拒；
   * 补齐后历史合法，宿主无需重建 Agent。
   */
  async *backfillAborted(
    toolCalls: ToolCall[],
    answered?: Set<string>,
  ): AsyncGenerator<AgentEvent, void, unknown> {
    for (const toolCall of toolCalls) {
      if (answered?.has(toolCall.id)) {
        continue;
      }
      yield new ToolEventBuilder(toolCall).result(ABORTED_RESULT);
      this.deps.contextManager.addMessage({
        role: 'tool',
        content: `Error: ${ABORTED_RESULT.error}`,
        toolCallId: toolCall.id,
        name: toolCall.name,
      });
    }
  }
}
