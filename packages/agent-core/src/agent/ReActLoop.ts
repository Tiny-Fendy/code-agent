/**
 * ReAct 主循环
 *
 * 编排「压缩检查 → 思考 → 观察 → 再思考」，直到给出最终答案、
 * 达到最大步数或被中断。循环只依赖协作对象，不持有 run 生命周期。
 */

import type { AgentEvent, SendResult } from '../types.js';
import type { ContextManager } from '../context/ContextManager.js';
import { AgentEvents } from './AgentEvents.js';
import type { LLMCaller } from './LLMCaller.js';
import type { ToolOrchestrator } from './ToolOrchestrator.js';
import type { Compactor } from './Compactor.js';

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
      const { message: assistantMessage, error } = yield* this.deps.caller.call();

      if (isAborted()) {
        return { status: 'aborted' };
      }
      if (error !== undefined) {
        return { status: 'llmFailed', message: error };
      }
      if (!assistantMessage) {
        // LLM 流既未给出完整消息也未报错（异常的上游行为）
        return { status: 'llmFailed', message: 'LLM 响应异常结束（无完整消息）' };
      }

      // 把 assistant 消息加入上下文
      contextManager.addMessage(assistantMessage);

      yield AgentEvents.messageComplete(assistantMessage, step + 1);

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
}
