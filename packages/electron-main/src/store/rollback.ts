/**
 * 变更回滚（第七期）
 *
 * 以 `Run.changeSet` 为边界：有写前快照的文件恢复原内容，新建文件删除。
 * 只读取快照、只写被回滚的路径；不触碰变更集之外的任何文件。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChangeSetRecord, Logger, RunId, SessionId } from '@code-agent/agent-core';
import type { RollbackFileResult, RollbackResult } from '@code-agent/contracts';
import type { StoragePaths } from './StoragePaths.js';

export interface RollbackInput {
  sessionId: SessionId;
  runId: RunId;
  changeSet: ChangeSetRecord;
  /** 缺省或为空表示全部回滚 */
  files?: string[];
}

export interface RunRollbackReader {
  rollback(input: RollbackInput): Promise<RollbackResult>;
}

export interface WorkspaceRollbackOptions {
  paths: StoragePaths;
  workspace: string;
  logger: Logger;
}

export class WorkspaceRollback implements RunRollbackReader {
  constructor(private readonly options: WorkspaceRollbackOptions) {}

  async rollback(input: RollbackInput): Promise<RollbackResult> {
    const targets = input.files?.length ? input.files : input.changeSet.files;
    const known = new Set(input.changeSet.files);
    const snapshotDir = path.join(
      this.options.paths.snapshotsDir(input.sessionId),
      input.changeSet.snapshotId,
    );

    const files: RollbackFileResult[] = [];
    for (const relativePath of targets) {
      if (!known.has(relativePath)) {
        files.push({ path: relativePath, status: 'skipped', message: '不在本轮变更集内' });
        continue;
      }
      files.push(await this.restore(snapshotDir, relativePath));
    }
    return { sessionId: input.sessionId, runId: input.runId, files };
  }

  private async restore(snapshotDir: string, relativePath: string): Promise<RollbackFileResult> {
    const backup = resolveWithin(snapshotDir, relativePath);
    const target = resolveWithin(this.options.workspace, relativePath);
    if (!backup || !target) {
      return { path: relativePath, status: 'skipped', message: '路径越界' };
    }

    try {
      if (await exists(backup)) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.copyFile(backup, target);
        return { path: relativePath, status: 'restored' };
      }
      // 写前不存在（新建文件）：回滚即删除
      await fs.rm(target, { force: true });
      return { path: relativePath, status: 'deleted' };
    } catch (err) {
      this.options.logger.warn('回滚文件失败', {
        path: relativePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        path: relativePath,
        status: 'skipped',
        message: err instanceof Error ? err.message : String(err),
      };
    }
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
