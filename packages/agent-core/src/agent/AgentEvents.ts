/**
 * Agent 过程事件的构造工厂
 *
 * 事件形状集中在这里，循环 / 调用器 / 压缩器只表达「发生了什么」，
 * 不重复拼装事件对象，避免同类事件在不同模块里漂移。
 */

import type { AgentEvent, ChatMessage } from '../types.js';
import type { ErrorKind } from '../errors/kinds.js';

export const AgentEvents = {
  textDelta(delta: string): AgentEvent {
    return { type: 'text_delta', data: { delta } };
  },

  toolCallDelta(
    toolCalls: Array<{ id: string; name: string; arguments: string }>,
  ): AgentEvent {
    return { type: 'tool_call_delta', data: { toolCalls } };
  },

  messageComplete(message: ChatMessage, step: number): AgentEvent {
    return { type: 'message_complete', data: { message, step } };
  },

  contextCompact(before: number, after: number): AgentEvent {
    return { type: 'context_compact', data: { before, after } };
  },

  llmRetry(data: {
    kind: ErrorKind;
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    message: string;
  }): AgentEvent {
    return { type: 'llm_retry', data };
  },
};
