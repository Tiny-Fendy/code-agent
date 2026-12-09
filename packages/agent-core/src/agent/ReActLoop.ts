/**
 * ReAct 主循环
 *
 * 编排「压缩检查 → 思考 → 观察 → 再思考」，直到给出最终答案、
 * 达到最大步数或被中断。循环只依赖协作对象，不持有 run 生命周期。
 */

import type { AgentEvent, SendResult } from '../types.js';
import type { ContextManager } from '../context/ContextManager.js';
import { AgentEvents } from './AgentEvents.js';
import type { LLMCallResult, LLMCaller } from './LLMCaller.js';
import type { ToolOrchestrator } from './ToolOrchestrator.js';
import type { Compactor } from './Compactor.js';

/** 流式中断时追加到部分输出末尾的标记（同时用于上下文与 UI） */
const INTERRUPTED_MARKER = '\n\n（输出被用户中断）';

export interface ReActLoopDeps {
  contextManager: ContextManager;
  caller: LLMCaller;
  tools: ToolOrchestrator;
  compactor: Compactor;
  maxSteps: number;
  isAborted(): boolean;
}

export class ReActLoop {
  constructor(private readonly deps: ReActLoopDeps) {}

  async *run(userMessage: string): AsyncGenerator<AgentEvent, SendResult, unknown> {
    const { contextManager, isAborted } = this.deps;

    // 1. 添加用户消息到上下文
    contextManager.addMessage({
      role: 'user',
      content: userMessage,
    });

    // 2. ReAct 循环
    for (let step = 0; step < this.deps.maxSteps; step++) {
      if (isAborted()) {
        return { status: 'aborted' };
      }

      // ---- 上下文压缩检查：逼近窗口上限时先压缩再思考 ----
      yield* this.deps.compactor.maybeCompact();
      if (isAborted()) {
        return { status: 'aborted' };
      }

      // ---- 思考阶段：调用 LLM ----
      const call = yield* this.deps.caller.call(step + 1);

      if (isAborted()) {
        // 中断语义：已输出的部分必须固化，已声明的工具必须补齐
        yield* this.finalizeInterrupted(call, step + 1);
        return { status: 'aborted' };
      }
      if (call.error !== undefined) {
        return {
          status: 'llmFailed',
          message: call.error,
          kind: call.kind,
          retryable: call.retryable,
          attempts: call.attempts,
          hint: call.hint,
        };
      }
      if (!call.message) {
        // 兜底：provider 未给错误也未给完整消息（异常的上游实现）
        return {
          status: 'llmFailed',
          message: 'LLM 响应异常结束（无完整消息）',
          kind: 'stream_broken',
          retryable: true,
          attempts: call.attempts ?? 1,
          hint: '输出流意外结束',
        };
      }

      const assistantMessage = call.message;

      // 把 assistant 消息加入上下文
      contextManager.addMessage(assistantMessage);

      yield AgentEvents.messageComplete(assistantMessage, {
        step: step + 1,
        attempt: call.attempts ?? 1,
      });

      // ---- 判断：是否需要工具调用 ----
      const toolCalls = assistantMessage.toolCalls;
      if (!toolCalls || toolCalls.length === 0) {
        // 没有工具调用 = LLM 给出了最终答案，循环结束
        return { status: 'completed', steps: step + 1 };
      }

      // assistant 消息已落地：此时中断必须补齐工具结果，否则 tool_call 缺配对
      if (isAborted()) {
        yield* this.deps.tools.backfillAborted(toolCalls);
        return { status: 'aborted' };
      }

      // 记录已回灌结果的 toolCall.id：中断时据此判定缺口，与中断发生位置解耦
      const answered = new Set<string>();
      for (const toolCall of toolCalls) {
        if (isAborted()) break;

        const toolResult = yield* this.deps.tools.execute(toolCall, step + 1, answered);
        if (toolResult) {
          return toolResult;
        }
      }

      if (isAborted()) {
        yield* this.deps.tools.backfillAborted(toolCalls, answered);
        return { status: 'aborted' };
      }

      // 继续下一轮思考（循环回到 LLM 调用）
    }

    // 超出最大步数
    return { status: 'maxSteps', steps: this.deps.maxSteps };
  }

  /**
   * 中断收口：按中断发生的阶段固化已经产生的输出
   *
   * - 流式中：partial text + 中断标记，作为 interrupted assistant 消息入上下文
   * - 已声明未执行：补齐每个 tool_call 的「未执行」tool 消息
   * - 完整消息已产生：正常入上下文，再补齐未执行的工具
   */
  private async *finalizeInterrupted(
    call: LLMCallResult,
    step: number,
  ): AsyncGenerator<AgentEvent, void, unknown> {
    const { contextManager } = this.deps;
    const attempt = call.attempts ?? 1;

    if (call.message) {
      contextManager.addMessage(call.message);
      const toolCalls = call.message.toolCalls;
      if (toolCalls && toolCalls.length > 0) {
        yield* this.deps.tools.backfillAborted(toolCalls);
      }
      return;
    }

    if (call.partialText) {
      // UI 已显示部分文本，这里只补中断标记，保持两边一致
      yield AgentEvents.textDelta(INTERRUPTED_MARKER, { step, attempt });
      contextManager.addMessage({
        role: 'assistant',
        content: call.partialText + INTERRUPTED_MARKER,
        interrupted: true,
      });
    }
  }
}
