/**
 * Agent 执行事件契约（内核定义，本包仅 re-export）
 *
 * 依赖方向：contracts → agent-core。事件是内核的过程词汇，
 * 终端引用同一份定义，避免镜像类型与结构断言。
 */

export type {
  ChatRole,
  ChatMessage,
  AgentEventType,
  AgentEvent,
  SendResult,
  ToolConfirmCallback,
  AgentOptions,
} from '@code-agent/agent-core';
