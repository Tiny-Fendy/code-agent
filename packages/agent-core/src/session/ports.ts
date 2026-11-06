/**
 * 会话内核的端口契约
 *
 * 内核零 IO、零 UI、零平台依赖：全部外部能力通过端口注入。
 * 各宿主的实现映射见 openspec/systems/session.md 第 6 节。
 */

import type {
  Logger,
  SessionId,
  SessionStatus,
  ToolCall,
  TurnId,
  UserInputCallback,
} from '@code-agent/contracts';
import type {
  LoadedSession,
  SessionMeta,
  SummaryRecord,
  TurnHeader,
  TurnRecord,
} from './types.js';

/** 时钟端口（可注入，便于测试与回放） */
export interface Clock {
  now(): number;
}

/** ID 生成端口（默认 UUID；测试可注入固定值） */
export interface IdFactory {
  nextSessionId(): SessionId;
  nextTurnId(): TurnId;
}

/** 工具确认请求：决议键由 sessionId + turnId + toolCall.id 共同构成 */
export interface ToolConfirmRequest {
  sessionId: SessionId;
  turnId: TurnId;
  toolCall: ToolCall;
}

/** 会话持久化端口（本变更只提供内存实现，磁盘实现属 A 任务） */
export interface SessionStore {
  create(meta: SessionMeta): Promise<void>;
  /** 轮次开始时写 header（write-ahead） */
  appendTurnHeader(sessionId: SessionId, header: TurnHeader): Promise<void>;
  /** 终局后补全记录 */
  finalizeTurn(sessionId: SessionId, record: TurnRecord): Promise<void>;
  appendSummary(sessionId: SessionId, summary: SummaryRecord): Promise<void>;
  updateStatus(sessionId: SessionId, status: SessionStatus, updatedAt: number): Promise<void>;
  /**
   * 加载会话
   *
   * 契约：只有 header、未终局的 Turn 必须以 `interrupted` 终局返回（endedAt = startedAt，
   * messages 为空），由内核直接按"该轮未完成"重放。
   */
  load(sessionId: SessionId): Promise<LoadedSession>;
  /** 列出全部会话元信息，按 createdAt 升序 */
  list(): Promise<SessionMeta[]>;
}

/** 内核依赖的全部宿主能力 */
export interface SessionPorts {
  store: SessionStore;
  /** 高危工具确认；缺失由内核按拒绝处理（fail closed） */
  confirm: (req: ToolConfirmRequest) => Promise<boolean>;
  /** ask_user 能力；未提供时沿用 Agent 的降级行为 */
  askUser?: UserInputCallback;
  logger: Logger;
  clock: Clock;
  ids: IdFactory;
}
