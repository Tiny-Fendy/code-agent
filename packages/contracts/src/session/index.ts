/**
 * 会话契约（跨包共享的会话词汇）
 *
 * 依赖方向：session → agent-events。
 * 这里只定义类型，不含状态机与行为 —— 会话内核在 agent-core，宿主适配在各端。
 */

import type { AgentEvent, SendResult } from '../agent-events/events.js';

/** 会话唯一标识（跨宿主稳定） */
export type SessionId = string;

/** 单轮往返的唯一标识 */
export type TurnId = string;

/**
 * 会话状态
 *
 * - idle：空闲，可开始新一轮
 * - running：Turn 执行中
 * - awaiting_confirm：等待高危工具确认
 * - aborting：正在中止当前 Turn
 * - closed：终态，只读
 */
export type SessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_confirm'
  | 'aborting'
  | 'closed';

/**
 * 会话创建时固定的作用域
 *
 * 创建后不可变：配置或工作区变更不作用于已有会话。
 * `configSnapshot` 不得包含 apiKey 等凭据（宿主负责脱敏）。
 */
export interface SessionScope {
  /** 工作区绝对路径 */
  workspace: string;
  /** 创建时的配置快照（模型等非敏感字段） */
  configSnapshot: Record<string, unknown>;
}

/** 会话对外信息（RPC `chat.getSession` 返回值） */
export interface SessionInfo {
  sessionId: SessionId;
  status: SessionStatus;
  scope: SessionScope;
}


/**
 * Turn 终局结果
 *
 * 在 SendResult 基础上补充两种与引擎无关的终局：
 * - failed：内核侧异常（非 LLM 错误）
 * - interrupted：进程崩溃后恢复时发现的未完成轮次
 */
export type TurnOutcome =
  | SendResult
  | { status: 'failed'; message: string }
  | { status: 'interrupted' };

/**
 * 会话事件：Agent 过程事件 + 会话/轮次归属
 *
 * 由 Session 在事件出口处附加，Agent 本身不感知会话。
 */
export type SessionEvent = AgentEvent & {
  sessionId: SessionId;
  turnId: TurnId;
};
