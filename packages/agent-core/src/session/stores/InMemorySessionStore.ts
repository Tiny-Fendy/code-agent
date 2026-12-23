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

import type { SessionId, SessionStatus } from '../../types.js';
import type { AgentMode } from '../../tools/toolProfiles.js';
import type { TodoItem } from '../../tools/todo/types.js';
import { SessionNotFoundError } from '../errors.js';
import type { SessionStore } from '../ports.js';
import type {
  LoadedSession,
  SessionMeta,
  SummaryRecord,
  RunHeader,
  RunRecord,
} from '../types.js';

interface SessionEntry {
  meta: SessionMeta;
  /** 按开始顺序保存的 header（含尚未终局的轮次） */
  headers: RunHeader[];
  /** 已终局的记录，按 runId 索引 */
  records: Map<string, RunRecord>;
  summaries: SummaryRecord[];
  /** 会话级任务清单（全量快照） */
  todos: TodoItem[];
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
      todos: [],
    });
  }

  async appendRunHeader(sessionId: SessionId, header: RunHeader): Promise<void> {
    const entry = this.require(sessionId);
    entry.headers.push(structuredClone(header));
    entry.meta.runCount = Math.max(entry.meta.runCount, header.index);
    entry.meta.updatedAt = Math.max(entry.meta.updatedAt, header.startedAt);
  }

  async finalizeRun(sessionId: SessionId, record: RunRecord): Promise<void> {
    const entry = this.require(sessionId);
    entry.records.set(record.runId, structuredClone(record));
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

  async updateMode(sessionId: SessionId, mode: AgentMode, updatedAt: number): Promise<void> {
    const entry = this.require(sessionId);
    entry.meta.mode = mode;
    entry.meta.updatedAt = Math.max(entry.meta.updatedAt, updatedAt);
  }

  async saveTodos(sessionId: SessionId, todos: TodoItem[]): Promise<void> {
    const entry = this.require(sessionId);
    entry.todos = structuredClone(todos);
  }

  async load(sessionId: SessionId): Promise<LoadedSession> {
    const entry = this.require(sessionId);
    const runs = entry.headers
      .map((header) => this.materialize(header, entry))
      .sort((a, b) => a.index - b.index);
    const summaries = [...entry.summaries].sort((a, b) => a.createdAt - b.createdAt);
    return {
      meta: structuredClone(entry.meta),
      runs,
      summaries: structuredClone(summaries),
      todos: structuredClone(entry.todos),
    };
  }

  async list(): Promise<SessionMeta[]> {
    return [...this.sessions.values()]
      .map((entry) => structuredClone(entry.meta))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /**
   * header → RunRecord：已终局的取记录，未终局的按 `interrupted` 终局
   *
   * 未终局轮次的时间与消息均按最小可用值返回，恢复时据此得知"该轮不可信"。
   */
  private materialize(header: RunHeader, entry: SessionEntry): RunRecord {
    const record = entry.records.get(header.runId);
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
