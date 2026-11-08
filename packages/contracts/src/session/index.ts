/**
 * 会话契约（内核定义，本包仅 re-export）
 *
 * 依赖方向：contracts → agent-core。会话词汇（身份 / 状态 / scope / 事件）
 * 由内核定义，这里只提供给终端消费。
 */

export type {
  SessionId,
  RunId,
  SessionStatus,
  SessionScope,
  SessionInfo,
  RunOutcome,
  SessionEvent,
} from '@code-agent/agent-core';
