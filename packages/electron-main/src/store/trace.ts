/**
 * 运行轨迹落盘（第七期 7.8）
 *
 * 一 Run 一文件：`sessions/<sessionId>/runs/<runId>.trace.jsonl`，边跑边追加。
 * - 内核只给结构元数据（无正文 / 无工具参数），本层只负责追加、fsync 与读取；
 * - Step / 工具结束 / 终局写盘后 fsync，崩溃最多丢最后几行；
 * - 崩溃状态只在读取时推导：Run 无终局记录且轨迹无 `end` → `crashed`；
 * - 按会话保留最近 50 个 Run 的轨迹，启动时补一次清理。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger, RunId, RunTraceSink, SessionId, TraceEntry } from '@code-agent/agent-core';
import type { RunTrace, RunTraceStatus } from '@code-agent/contracts';
import { JsonFileStore } from './JsonFileStore.js';
import type { StoragePaths } from './StoragePaths.js';

/** 每个会话保留轨迹的 Run 数（快照仍为 3，见 storage.md） */
export const MAX_TRACE_RUNS = 50;

/** 单次读取最多返回的轨迹条数（超出只返回尾部） */
export const MAX_TRACE_ENTRIES = 200;

/** 需要落盘后立即 fsync 的边界条目 */
const SYNC_TYPES = new Set<TraceEntry['type']>(['run_start', 'step', 'tool_end', 'end']);

export interface RunTraceWriteResult {
  /** 本次写入触发的清理数量（仅 run_start 可能非 0） */
  pruned?: number;
}

export interface RunTraceWriterOptions {
  paths: StoragePaths;
  logger: Logger;
}

export class RunTraceWriter implements RunTraceSink {
  /** 同一文件的写入串行化：保证行顺序与外层事件顺序一致 */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly options: RunTraceWriterOptions) {}

  record(sessionId: SessionId, runId: RunId, entry: TraceEntry): Promise<void> {
    const file = this.options.paths.traceFile(sessionId, runId);
    const previous = this.queues.get(file) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        if (entry.type === 'run_start') {
          await this.prune(sessionId);
        }
        await this.append(file, entry);
      })
      .catch((err: unknown) => {
        // 轨迹是观测线：写失败只记日志，绝不打断本轮
        this.options.logger.warn('运行轨迹写入失败', {
          sessionId,
          runId,
          error: errorMessage(err),
        });
      });
    this.queues.set(file, next);
    void next.finally(() => {
      if (this.queues.get(file) === next) this.queues.delete(file);
    });
    return next;
  }

  /** 等待已排队的写入全部完成（测试与退出前使用） */
  async flush(): Promise<void> {
    await Promise.all([...this.queues.values()]);
  }

  private async append(file: string, entry: TraceEntry): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const line = `${JSON.stringify(entry)}\n`;
    const handle = await fs.open(file, 'a');
    try {
      await handle.write(line);
      if (SYNC_TYPES.has(entry.type)) await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async prune(sessionId: SessionId): Promise<void> {
    try {
      await pruneTraces(this.options.paths.runsDir(sessionId), MAX_TRACE_RUNS - 1);
    } catch (err) {
      this.options.logger.warn('清理历史轨迹失败', {
        sessionId,
        error: errorMessage(err),
      });
    }
  }
}

export interface RunTraceReadInput {
  sessionId: SessionId;
  runId: RunId;
}

export interface RunTraceReader {
  read(input: RunTraceReadInput): Promise<RunTrace>;
}

export interface WorkspaceRunTraceOptions {
  paths: StoragePaths;
  logger: Logger;
  /** 读取 Run 记录以判断是否已有终局；缺省使用真实文件系统 */
  fileStore?: JsonFileStore;
}

export class WorkspaceRunTrace implements RunTraceReader {
  private readonly files: JsonFileStore;

  constructor(private readonly options: WorkspaceRunTraceOptions) {
    this.files = options.fileStore ?? new JsonFileStore();
  }

  async read(input: RunTraceReadInput): Promise<RunTrace> {
    const { sessionId, runId } = input;
    const file = this.options.paths.traceFile(sessionId, runId);

    let text: string | null;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (isEnoent(err)) return { sessionId, runId, status: 'missing', entries: [] };
      throw err;
    }

    const entries = this.parse(text, file);
    const status: RunTraceStatus = (await this.hasOutcome(sessionId, runId))
      ? 'complete'
      : entries.some((entry) => entry.type === 'end')
        ? 'complete'
        : 'crashed';

    if (entries.length <= MAX_TRACE_ENTRIES) {
      return { sessionId, runId, status, entries };
    }
    return {
      sessionId,
      runId,
      status,
      entries: entries.slice(-MAX_TRACE_ENTRIES),
      truncated: true,
    };
  }

  /** 逐行解析；损坏行（崩溃时的半行）跳过并记 warn */
  private parse(text: string, file: string): TraceEntry[] {
    const entries: TraceEntry[] = [];
    let invalid = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as TraceEntry;
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          entries.push(parsed);
        } else {
          invalid++;
        }
      } catch {
        invalid++;
      }
    }
    if (invalid > 0) {
      this.options.logger.warn('轨迹存在损坏行，已跳过', { file, invalid });
    }
    return entries;
  }

  /** Run 是否已有终局记录：有 outcome 说明正常收口，不是崩溃现场 */
  private async hasOutcome(sessionId: SessionId, runId: RunId): Promise<boolean> {
    const result = await this.files.read<unknown>(this.options.paths.runFile(sessionId, runId));
    const value = result?.value;
    if (!value || typeof value !== 'object') return false;
    return (value as { outcome?: unknown }).outcome !== undefined;
  }
}

/** 启动时补清理：异常退出可能留下超出保留窗口的轨迹 */
export async function cleanupAllTraces(paths: StoragePaths, logger: Logger): Promise<void> {
  let sessions: string[];
  try {
    sessions = await fs.readdir(paths.sessionsDir());
  } catch {
    return;
  }
  for (const sessionId of sessions) {
    try {
      await pruneTraces(paths.runsDir(sessionId), MAX_TRACE_RUNS);
    } catch (err) {
      logger.warn('启动清理运行轨迹失败', { sessionId, error: errorMessage(err) });
    }
  }
}

/** 按 mtime 保留最近 `keep` 个轨迹文件；目录不存在时静默跳过 */
async function pruneTraces(dir: string, keep: number): Promise<void> {
  let names: string[];
  try {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    names = dirents
      .filter((entry) => entry.isFile() && entry.name.endsWith('.trace.jsonl'))
      .map((entry) => entry.name);
  } catch {
    return;
  }
  if (names.length <= keep) return;

  const stats = await Promise.all(
    names.map(async (name) => {
      try {
        const stat = await fs.stat(path.join(dir, name));
        return { name, mtime: stat.mtimeMs };
      } catch {
        return { name, mtime: 0 };
      }
    }),
  );
  stats.sort((a, b) => b.mtime - a.mtime);
  for (const { name } of stats.slice(keep)) {
    await fs.rm(path.join(dir, name), { force: true });
  }
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
