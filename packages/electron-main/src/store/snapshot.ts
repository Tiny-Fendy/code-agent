/**
 * 写前快照（第七期）
 *
 * 宿主实现 `SnapshotPort`：把写工具即将覆盖的文件备份到
 * `sessions/<sessionId>/snapshots/<runId>/<相对路径>`。
 *
 * 约定：
 * - 新建文件（写前不存在）不落备份文件，回滚时据此删除；
 * - 同一 Run 同文件只保留写前首份；
 * - 保留最近 3 个 Run，新 Run 开始与启动时清理更早目录，失败只记日志。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger, RunId, SessionId, SnapshotPort } from '@code-agent/agent-core';
import type { StoragePaths } from './StoragePaths.js';

/** 每个会话保留的快照 Run 数（与 storage.md 一致） */
const KEEP_RUNS = 3;

export interface WorkspaceSnapshotOptions {
  paths: StoragePaths;
  /** 被操作仓库的绝对路径；相对路径以它为基准解析 */
  workspace: string;
  logger: Logger;
}

export class WorkspaceSnapshot implements SnapshotPort {
  constructor(private readonly options: WorkspaceSnapshotOptions) {}

  async begin(sessionId: SessionId, runId: RunId): Promise<string> {
    const dir = path.join(this.options.paths.snapshotsDir(sessionId), runId);
    // 先清理更早的 Run，再建当前目录：保证清理时不会误删本轮
    await pruneSnapshots(this.options.paths.snapshotsDir(sessionId), KEEP_RUNS - 1);
    await fs.mkdir(dir, { recursive: true });
    return runId;
  }

  async capture(sessionId: SessionId, snapshotId: string, relativePath: string): Promise<void> {
    const target = resolveWithin(this.options.workspace, relativePath);
    if (!target) {
      this.options.logger.warn('快照路径越界，已跳过', { path: relativePath });
      return;
    }

    const backup = path.join(this.options.paths.snapshotsDir(sessionId), snapshotId, relativePath);
    // 同轮同文件只保留首份（写前内容）
    if (await exists(backup)) return;

    const stat = await statOrNull(target);
    // 新建文件 / 目录：不落备份，回滚时按「删除」处理
    if (!stat?.isFile()) return;

    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.copyFile(target, backup);
  }
}

/** 启动时补清理：遍历全部会话的快照目录，处理异常退出残留 */
export async function cleanupAllSnapshots(paths: StoragePaths, logger: Logger): Promise<void> {
  let sessions: string[];
  try {
    sessions = await fs.readdir(paths.sessionsDir());
  } catch {
    return;
  }
  for (const sessionId of sessions) {
    try {
      await pruneSnapshots(paths.snapshotsDir(sessionId), KEEP_RUNS);
    } catch (err) {
      logger.warn('启动清理快照失败', { sessionId, error: errorMessage(err) });
    }
  }
}

/** 按目录 mtime 保留最近 `keep` 个 Run；目录不存在时静默跳过 */
async function pruneSnapshots(dir: string, keep: number): Promise<void> {
  let entries: string[];
  try {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    entries = dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return;
  }
  if (entries.length <= keep) return;

  const stats = await Promise.all(
    entries.map(async (name) => {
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
    await fs.rm(path.join(dir, name), { recursive: true, force: true });
  }
}

/** 解析工作区内路径；越界或指向根目录返回 null */
function resolveWithin(root: string, relativePath: string): string | null {
  const base = path.resolve(root);
  const target = path.resolve(base, relativePath);
  if (target === base) return null;
  return target.startsWith(base + path.sep) ? target : null;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function statOrNull(target: string): Promise<Awaited<ReturnType<typeof fs.stat>> | null> {
  try {
    return await fs.stat(target);
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
