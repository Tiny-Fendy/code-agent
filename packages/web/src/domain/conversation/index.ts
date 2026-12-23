/**
 * 对话领域模型导出
 *
 * 分层约定：本目录零外部依赖（不 import React / zustand / contracts），
 * presentation 只读 Conversation 的快照，所有状态变更经 Conversation 的意图方法。
 */

export { Conversation } from './Conversation';
export type { ConversationInit } from './Conversation';
export { Run } from './Run';
export { Message } from './Message';
export type { MessageRole } from './Message';
export { Part, TextPart, ToolCallPart } from './parts';
export type { ToolCallPartInit } from './parts';
export type {
  AgentMode,
  ConversationSnapshot,
  MessageSnapshot,
  PartKind,
  PartSnapshot,
  TextPartSnapshot,
  TodoSnapshot,
  ToolCallPartSnapshot,
  ToolCallSnapshot,
} from './snapshot';
export type {
  ConversationStatus,
  ToolCallState,
  ToolOutcome,
  RunError,
  RunOutcome,
  RunEvidence,
  VerificationEvidence,
  ChangeSetEvidence,
  LlmFailureDetails,
} from './outcome';
export { toRunError } from './outcome';
