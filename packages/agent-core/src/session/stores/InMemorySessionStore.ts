/**
 * 内存会话存储
 *
 * 用途：
 * - agent-core 单测；
 * - electron `SessionHost` 过渡期实现（真实磁盘存储属 A 任务）。
 *
 * 语义与 SessionStore 契约保持一致：读写都在内存中，但对外返回副本，
 * 避免调用方修改内部状态造成隐性共享。
 */

import type { SessionId, SessionStatus } from '@code-agent/contracts';
import { SessionNotFoundError } from '../errors.js';
import type { SessionStore } from '../ports.js';
import type {
  LoadedSession,
  SessionMeta,
  SummaryRecord,
  TurnHeader,
  TurnRecord,
} from '../types.js';

interface SessionEntry {
  meta: SessionMeta;
  /** 按开始顺序保存的 header（含尚未终局的轮次） */
  headers: TurnHeader[];
  /** 已终局的记录，按 turnId 索引 */
  records: Map<string, TurnRecord>;
  summaries: SummaryRecord[];
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<SessionId, SessionEntry>();

  async create(meta: SessionMeta): Promise<void> {
    if (this.sessions.has(meta.id)) {
      throw new Error(`会话 ${meta.id} 已存在`);
    }
    this.sessions.set(meta.id, {
      meta: structuredClone(meta),
      headers: [],
      records: new Map(),
      summaries: [],
    });
  }

  async appendTurnHeader(sessionId: SessionId, header: TurnHeader): Promise<void> {
    const entry = this.require(sessionId);
    entry.headers.push(structuredClone(header));
    entry.meta.turnCount = Math.max(entry.meta.turnCount, header.index);
    entry.meta.updatedAt = Math.max(entry.meta.updatedAt, header.startedAt);
  }

  async finalizeTurn(sessionId: SessionId, record: TurnRecord): Promise<void> {
    const entry = this.require(sessionId);
    entry.records.set(record.turnId, structuredClone(record));
    entry.meta.updatedAt = Math.max(entry.meta.updatedAt, record.endedAt);
  }

  async appendSummary(sessionId: SessionId, summary: SummaryRecord): Promise<void> {
    const entry = this.require(sessionId);
    entry.summaries.push(structuredClone(summary));
    entry.meta.updatedAt = Math.max(entry.meta.updatedAt, summary.createdAt);
  }

  async updateStatus(
    sessionId: SessionId,
    status: SessionStatus,
    updatedAt: number,
  ): Promise<void> {
    const entry = this.require(sessionId);
    entry.meta.status = status;
    entry.meta.updatedAt = Math.max(entry.meta.updatedAt, updatedAt);
  }

  async load(sessionId: SessionId): Promise<LoadedSession> {
    const entry = this.require(sessionId);
    const turns = entry.headers
      .map((header) => this.materialize(header, entry))
      .sort((a, b) => a.index - b.index);
    const summaries = [...entry.summaries].sort((a, b) => a.createdAt - b.createdAt);
    return {
      meta: structuredClone(entry.meta),
      turns,
      summaries: structuredClone(summaries),
    };
  }

  async list(): Promise<SessionMeta[]> {
    return [...this.sessions.values()]
      .map((entry) => structuredClone(entry.meta))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /**
   * header → TurnRecord：已终局的取记录，未终局的按 `interrupted` 终局
   *
   * 未终局轮次的时间与消息均按最小可用值返回，恢复时据此得知"该轮不可信"。
   */
  private materialize(header: TurnHeader, entry: SessionEntry): TurnRecord {
    const record = entry.records.get(header.turnId);
    if (record) return structuredClone(record);
    return {
      ...structuredClone(header),
      endedAt: header.startedAt,
      outcome: { status: 'interrupted' },
      messages: [],
    };
  }

  private require(sessionId: SessionId): SessionEntry {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    return entry;
  }
}
