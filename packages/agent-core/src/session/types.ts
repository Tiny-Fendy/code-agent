/**
 * 会话内核内部类型
 *
 * 与 contracts 的分工：
 * - 跨进程共享的身份/状态/事件类型在 `@code-agent/contracts`；
 * - 这里只放内核与存储端口之间的数据结构（不参与 RPC 传输，可直接演化）。
 */

import type {
  ChatMessage,
  SessionId,
  SessionScope,
  SessionStatus,
  TurnId,
  TurnOutcome,
} from '@code-agent/contracts';

export type { SessionScope };

/** 会话元信息（持久化 `meta` 的运行时形状） */
export interface SessionMeta {
  id: SessionId;
  scope: SessionScope;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  /** 已开始的 Turn 数量（header 落盘即计数，含未终局） */
  turnCount: number;
}

/** Turn 开始时的写前记录（write-ahead） */
export interface TurnHeader {
  turnId: TurnId;
  /** 轮次序号，从 1 开始单调递增 */
  index: number;
  /** 本轮用户输入 */
  input: string;
  startedAt: number;
}

/** Turn 的完整记录（终局后补全） */
export interface TurnRecord extends TurnHeader {
  endedAt: number;
  outcome: TurnOutcome;
  /** 本轮新增的消息（不含恢复注入与压缩替换） */
  messages: ChatMessage[];
}

/**
 * 上下文压缩摘要
 *
 * `coveredBeforeTurnIndex` 表示该摘要覆盖 "index 小于该值" 的全部内容；
 * 恢复时从该轮开始重放流水，宁可少量重复也不丢失。
 */
export interface SummaryRecord {
  coveredBeforeTurnIndex: number;
  text: string;
  createdAt: number;
}

/** 一轮的终局结果（`startTurn` 事件流的生成器返回值） */
export interface TurnResult {
  turnId: TurnId;
  outcome: TurnOutcome;
}

/** 存储加载结果；`turns` 按 index 升序，`summaries` 按 createdAt 升序 */
export interface LoadedSession {
  meta: SessionMeta;
  turns: TurnRecord[];
  summaries: SummaryRecord[];
}
