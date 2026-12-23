/**
 * 磁盘会话存储（JsonSessionStore）
 *
 * 与 `InMemorySessionStore` 共用同一组契约测试，语义逐条对齐：
 * create / appendRunHeader / finalizeRun / appendSummary / updateStatus / load / list。
 *
 * 并发模型：
 * - 单进程内所有写操作经一把 `Mutex` 串行化，读操作不加锁（文件写入是原子替换）；
 * - 不提供跨进程文件锁。同一 userData 目录只允许一个应用实例写入，
 *   多实例并发写会互相覆盖，属明确不支持的使用方式（见 openspec/systems/storage.md）。
 *
 * 失败语义：
 * - 任何写失败都抛 `StoreWriteError`，绝不吞错或返回成功；
 * - 写入顺序为「数据文件在前、meta 在后」。meta 写失败时磁盘可能暂时领先 meta，
 *   但下一次 load 会按 runs/summaries 重新计算 runCount 与 updatedAt（自愈），
 *   未终局的 Run 按 `interrupted` 收口；
 * - 读取到损坏文件抛 `StoreCorruptError`，不静默跳过。
 */

import path from 'node:path';
import type {
  AgentMode,
  ChatMessage,
  LoadedSession,
  RunHeader,
  RunOutcomeDetails,
  RunRecord,
  SessionId,
  SessionMeta,
  SessionStatus,
  SessionStore,
  SummaryRecord,
  TodoItem,
} from '@code-agent/agent-core';
import { SessionNotFoundError, isAgentMode } from '@code-agent/agent-core';
import { InvalidPathSegmentError, StoreWriteError } from './errors.js';
import { JsonFileStore, nodeFileSystem } from './JsonFileStore.js';
import type { FileSystemLike } from './JsonFileStore.js';
import { Mutex } from './Mutex.js';
import { runMigrations } from './migrations.js';
import { STORAGE_SCHEMA_VERSION, toStoredMessages } from './schema.js';
import type {
  RunFile,
  SessionMetaFile,
  StoredDocument,
  StoredMessage,
  StoredRunOutcome,
  SummaryFile,
  TodosFile,
} from './schema.js';
import type { StoragePaths } from './StoragePaths.js';

export interface JsonSessionStoreOptions {
  paths: StoragePaths;
  /** 复用外部装配好的文件存储（便于注入故障）；缺省使用真实文件系统 */
  fileStore?: JsonFileStore;
  /** 仅用于目录枚举与 stat，缺省使用真实文件系统 */
  fs?: FileSystemLike;
}

const LOCK_KEY = 'json-session-store';

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

/** 去掉持久化专用的 id，还原成运行时消息 */
function toChatMessage(message: StoredMessage): ChatMessage {
  const result: ChatMessage = { role: message.role, content: message.content };
  if (message.toolCalls) result.toolCalls = message.toolCalls;
  if (message.toolCallId) result.toolCallId = message.toolCallId;
  if (message.name) result.name = message.name;
  if (message.interrupted !== undefined) result.interrupted = message.interrupted;
  return result;
}

/** 只带回磁盘上真实存在的错误分类字段，避免凭空造出 undefined 键 */
function toOutcomeDetails(outcome: StoredRunOutcome): RunOutcomeDetails {
  const details: RunOutcomeDetails = {};
  if (outcome.kind !== undefined) details.kind = outcome.kind;
  if (outcome.retryable !== undefined) details.retryable = outcome.retryable;
  if (outcome.attempts !== undefined) details.attempts = outcome.attempts;
  if (outcome.hint !== undefined) details.hint = outcome.hint;
  return details;
}

/** 持久化 outcome → 运行时联合类型（补齐各分支必填字段） */
function toRunOutcome(outcome: StoredRunOutcome): RunRecord['outcome'] {
  const details = toOutcomeDetails(outcome);
  switch (outcome.status) {
    case 'completed':
      return { ...details, status: 'completed', steps: outcome.steps ?? 0 };
    case 'finished':
      return {
        ...details,
        status: 'finished',
        steps: outcome.steps ?? 0,
        summary: outcome.summary ?? '',
      };
    case 'maxSteps':
      return { ...details, status: 'maxSteps', steps: outcome.steps ?? 0 };
    case 'llmFailed':
      return { ...details, status: 'llmFailed', message: outcome.message ?? '' };
    case 'aborted':
      return { ...details, status: 'aborted' };
    case 'failed':
      return { ...details, status: 'failed', message: outcome.message ?? '' };
    case 'interrupted':
      return { ...details, status: 'interrupted' };
  }
}

/** 带回磁盘上真实存在的 Run 扩展字段 */
function withRunExtras(record: RunRecord, file: RunFile): RunRecord {
  if (file.model !== undefined) record.model = file.model;
  if (file.usage !== undefined) record.usage = file.usage;
  if (file.steps !== undefined) record.steps = file.steps;
  if (file.verification !== undefined) record.verification = file.verification;
  if (file.changeSet !== undefined) record.changeSet = file.changeSet;
  return record;
}

/** 持久化 Run → 运行时记录；缺 outcome/endedAt 表示写前中断 */
function toRunRecord(file: RunFile): RunRecord {
  const base = {
    runId: file.runId,
    index: file.index,
    input: file.input,
    startedAt: file.startedAt,
  };
  if (!file.outcome || typeof file.endedAt !== 'number') {
    return withRunExtras({
      ...base,
      endedAt: file.startedAt,
      outcome: { status: 'interrupted' },
      messages: [],
    }, file);
  }
  return withRunExtras({
    ...base,
    endedAt: file.endedAt,
    outcome: toRunOutcome(file.outcome),
    messages: file.messages.map(toChatMessage),
  }, file);
}

function toMeta(file: SessionMetaFile): SessionMeta {
  const meta: SessionMeta = {
    id: file.id,
    scope: file.scope,
    status: file.status,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
    runCount: file.runCount,
  };
  // 旧数据无 mode 字段：不补键，交给内核按 build 处理（不升 schema 版本）
  if (isAgentMode(file.mode)) meta.mode = file.mode;
  return meta;
}

export class JsonSessionStore implements SessionStore {
  private readonly paths: StoragePaths;
  private readonly files: JsonFileStore;
  private readonly fs: FileSystemLike;
  private readonly mutex = new Mutex();

  constructor(options: JsonSessionStoreOptions) {
    this.paths = options.paths;
    this.files = options.fileStore ?? new JsonFileStore();
    this.fs = options.fs ?? nodeFileSystem;
  }

  async create(meta: SessionMeta): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const metaPath = this.paths.sessionMetaFile(meta.id);
      const existing = await this.files.read<unknown>(metaPath);
      if (existing) {
        throw new Error(`会话 ${meta.id} 已存在`);
      }

      try {
        await this.fs.mkdir(this.paths.runsDir(meta.id), { recursive: true });
        await this.fs.mkdir(this.paths.summariesDir(meta.id), { recursive: true });
        await this.fs.mkdir(this.paths.snapshotsDir(meta.id), { recursive: true });
      } catch (err) {
        throw new StoreWriteError(metaPath, 'write', err);
      }

      await this.writeMeta(meta);
    });
  }

  async appendRunHeader(sessionId: SessionId, header: RunHeader): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const state = await this.readState(sessionId);

      const file: RunFile = {
        version: STORAGE_SCHEMA_VERSION,
        runId: header.runId,
        index: header.index,
        input: header.input,
        messages: [],
        startedAt: header.startedAt,
      };
      // 写前记录先落盘：即使随后 meta 写入失败，load 也能发现"已开始未终局"
      await this.files.write(this.paths.runFile(sessionId, header.runId), file);

      state.meta.runCount = Math.max(state.meta.runCount, header.index);
      state.meta.updatedAt = Math.max(state.meta.updatedAt, header.startedAt);
      await this.writeMeta(state.meta);
    });
  }

  async finalizeRun(sessionId: SessionId, record: RunRecord): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const state = await this.readState(sessionId);

      const file: RunFile = {
        version: STORAGE_SCHEMA_VERSION,
        runId: record.runId,
        index: record.index,
        input: record.input,
        messages: toStoredMessages(record.runId, record.messages),
        outcome: record.outcome,
        ...(record.model !== undefined ? { model: record.model } : {}),
        ...(record.usage !== undefined ? { usage: record.usage } : {}),
        ...(record.steps !== undefined ? { steps: record.steps } : {}),
        ...(record.verification !== undefined
          ? { verification: record.verification }
          : {}),
        ...(record.changeSet !== undefined ? { changeSet: record.changeSet } : {}),
        startedAt: record.startedAt,
        endedAt: record.endedAt,
      };
      await this.files.write(this.paths.runFile(sessionId, record.runId), file);

      state.meta.runCount = Math.max(state.meta.runCount, record.index);
      state.meta.updatedAt = Math.max(state.meta.updatedAt, record.endedAt);
      await this.writeMeta(state.meta);
    });
  }

  async appendSummary(sessionId: SessionId, summary: SummaryRecord): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const state = await this.readState(sessionId);

      // 序号保证同一 createdAt 下与内存实现的插入顺序一致
      const sequence = state.summaries.length + 1;
      const id = `sum-${pad(sequence, 6)}-${pad(summary.coveredBeforeTurnIndex, 6)}-${summary.createdAt}`;
      const file: SummaryFile = {
        version: STORAGE_SCHEMA_VERSION,
        id,
        coveredBeforeTurnIndex: summary.coveredBeforeTurnIndex,
        text: summary.text,
        createdAt: summary.createdAt,
      };
      await this.files.write(this.paths.summaryFile(sessionId, id), file);

      state.meta.updatedAt = Math.max(state.meta.updatedAt, summary.createdAt);
      await this.writeMeta(state.meta);
    });
  }

  async updateStatus(
    sessionId: SessionId,
    status: SessionStatus,
    updatedAt: number,
  ): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const state = await this.readState(sessionId);
      state.meta.status = status;
      state.meta.updatedAt = Math.max(state.meta.updatedAt, updatedAt);
      await this.writeMeta(state.meta);
    });
  }

  async updateMode(sessionId: SessionId, mode: AgentMode, updatedAt: number): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const state = await this.readState(sessionId);
      state.meta.mode = mode;
      state.meta.updatedAt = Math.max(state.meta.updatedAt, updatedAt);
      await this.writeMeta(state.meta);
    });
  }

  /**
   * 覆盖写会话级任务清单
   *
   * 先校验会话存在（meta 可读），再原子写 `todos.json`：
   * 清单缺失是合法状态（旧会话、从未调用 todo_write），读取时按空清单处理。
   */
  async saveTodos(sessionId: SessionId, todos: TodoItem[]): Promise<void> {
    await this.mutex.run(LOCK_KEY, async () => {
      const meta = await this.readDocument<SessionMetaFile>(
        this.paths.sessionMetaFile(sessionId),
      );
      if (!meta) throw new SessionNotFoundError(sessionId);

      const path = this.paths.todosFile(sessionId);
      try {
        await this.files.write(path, { version: STORAGE_SCHEMA_VERSION, todos } satisfies TodosFile);
      } catch (err) {
        throw new StoreWriteError(path, 'write', err);
      }
    });
  }

  async load(sessionId: SessionId): Promise<LoadedSession> {
    const state = await this.readState(sessionId);
    return {
      meta: state.meta,
      runs: state.runs.map(toRunRecord),
      summaries: state.summaries.map(toSummaryRecord),
      todos: state.todos,
    };
  }

  async list(): Promise<SessionMeta[]> {
    const names = await this.listNames(this.paths.sessionsDir());
    const metas: SessionMeta[] = [];

    for (const name of names) {
      const dir = path.join(this.paths.sessionsDir(), name);
      const info = await this.fs.stat(dir).catch((err: unknown) => {
        if (isEnoent(err)) return null;
        throw err;
      });
      if (!info?.isDirectory()) continue;

      try {
        const state = await this.readState(name);
        metas.push(state.meta);
      } catch (err) {
        // 目录存在但无 meta（创建中途失败）或非会话目录：跳过
        if (err instanceof SessionNotFoundError || err instanceof InvalidPathSegmentError) {
          continue;
        }
        throw err;
      }
    }

    return metas.sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
  }

  /** 读取并自愈 meta：runCount / updatedAt 以 runs 与 summaries 的实际内容为准 */
  private async readState(sessionId: SessionId): Promise<{
    meta: SessionMeta;
    runs: RunFile[];
    summaries: SummaryFile[];
    todos: TodoItem[];
  }> {
    const file = await this.readDocument<SessionMetaFile>(
      this.paths.sessionMetaFile(sessionId),
    );
    if (!file) throw new SessionNotFoundError(sessionId);

    const [runs, summaries, todos] = await Promise.all([
      this.readRuns(sessionId),
      this.readSummaries(sessionId),
      this.readTodos(sessionId),
    ]);

    const meta = toMeta(file);
    for (const run of runs) {
      meta.runCount = Math.max(meta.runCount, run.index);
      meta.updatedAt = Math.max(meta.updatedAt, run.endedAt ?? run.startedAt);
    }
    for (const summary of summaries) {
      meta.updatedAt = Math.max(meta.updatedAt, summary.createdAt);
    }

    return { meta, runs, summaries, todos };
  }

  private async readRuns(sessionId: SessionId): Promise<RunFile[]> {
    const names = await this.listNames(this.paths.runsDir(sessionId));
    const runs: RunFile[] = [];

    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = await this.readDocument<RunFile>(
        path.join(this.paths.runsDir(sessionId), name),
      );
      if (file) runs.push(file);
    }

    return runs.sort((a, b) => a.index - b.index || a.runId.localeCompare(b.runId));
  }

  private async readSummaries(sessionId: SessionId): Promise<SummaryFile[]> {
    const names = await this.listNames(this.paths.summariesDir(sessionId));
    const summaries: SummaryFile[] = [];

    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = await this.readDocument<SummaryFile>(
        path.join(this.paths.summariesDir(sessionId), name),
      );
      if (file) {
        // 兼容无 id 的旧摘要：用文件名兜底
        summaries.push({ ...file, id: file.id ?? path.basename(name, '.json') });
      }
    }

    return summaries.sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
  }

  /** 读取任务清单；文件缺失（旧会话 / 从未写过清单）按空清单处理 */
  private async readTodos(sessionId: SessionId): Promise<TodoItem[]> {
    const file = await this.readDocument<TodosFile>(this.paths.todosFile(sessionId));
    return file?.todos ?? [];
  }

  /** 读取并执行 migration；文件不存在返回 null */
  private async readDocument<T extends StoredDocument>(filePath: string): Promise<T | null> {
    const result = await this.files.read<unknown>(filePath);
    if (!result) return null;
    return runMigrations<T>(result.value).value;
  }

  private async writeMeta(meta: SessionMeta): Promise<void> {
    const file: SessionMetaFile = { version: STORAGE_SCHEMA_VERSION, ...meta };
    await this.files.write(this.paths.sessionMetaFile(meta.id), file);
  }

  private async listNames(dir: string): Promise<string[]> {
    try {
      return await this.fs.readdir(dir);
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
  }
}

function toSummaryRecord(file: SummaryFile): SummaryRecord {
  return {
    coveredBeforeTurnIndex: file.coveredBeforeTurnIndex,
    text: file.text,
    createdAt: file.createdAt,
  };
}
