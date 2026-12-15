/**
 * Agent 执行事件契约（内核定义，本包仅 re-export）
 *
 * 依赖方向：contracts → agent-core。事件是内核的过程词汇，
 * 终端引用同一份定义，避免镜像类型与结构断言。
 */

import type { RunEvidence, SendResult } from '@code-agent/agent-core';

export type {
  ChatRole,
  ChatMessage,
  AgentEventType,
  AgentEvent,
  SendResult,
  RunEvidence,
  ToolConfirmCallback,
  AgentOptions,
} from '@code-agent/agent-core';

/**
 * 聊天流终局：Agent 终局 + 会话级本轮证据
 *
 * 与 `SendResult` 分开是因为证据由会话内核采集（验证命令、文件改动），
 * 不是引擎的退出语义；终端一次拿到「结果 + 本轮证据」。
 *
 * `runId` 是宿主侧本轮 id（`RunRecord.runId`）：差异、轨迹与回滚都按它索引，
 * 前端不得自造 id 替代。
 */
export type ChatSendResult = SendResult & RunEvidence & { runId: string };
