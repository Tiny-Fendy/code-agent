/**
 * 写前快照宿主实现
 *
 * 覆盖：备份写入、新建文件不留备份、同轮首份、路径越界拒绝、保留窗口与启动清理。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NullLogger } from '@code-agent/agent-core';
import { StoragePaths } from '../StoragePaths.js';
import { WorkspaceSnapshot, cleanupAllSnapshots } from '../snapshot.js';

describe('WorkspaceSnapshot', () => {
  let root: string;
  let workspace: string;
  let paths: StoragePaths;
  let snapshot: WorkspaceSnapshot;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'snapshot-store-'));
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'snapshot-workspace-'));
    paths = new StoragePaths(root);
    snapshot = new WorkspaceSnapshot({ paths, workspace, logger: new NullLogger() });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });

  async function write(file: string, content: string): Promise<void> {
    const target = path.join(workspace, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }

  async function readBackup(sessionId: string, runId: string, file: string): Promise<string> {
    return fs.readFile(path.join(paths.snapshotsDir(sessionId), runId, file), 'utf8');
  }

  async function backupExists(sessionId: string, runId: string, file: string): Promise<boolean> {
    try {
      await fs.access(path.join(paths.snapshotsDir(sessionId), runId, file));
      return true;
    } catch {
      return false;
    }
  }

  it('begin 建立 Run 目录并返回 runId', async () => {
    await expect(snapshot.begin('s1', 'r1')).resolves.toBe('r1');
    await expect(fs.stat(path.join(paths.snapshotsDir('s1'), 'r1'))).resolves.toBeTruthy();
  });

  it('capture 备份写前内容，支持嵌套路径', async () => {
    await write('src/a.ts', 'origin');
    const id = await snapshot.begin('s1', 'r1');

    await snapshot.capture('s1', id, 'src/a.ts');

    await expect(readBackup('s1', 'r1', 'src/a.ts')).resolves.toBe('origin');
  });

  it('新建文件不落备份，回滚按「删除」处理', async () => {
    const id = await snapshot.begin('s1', 'r1');

    await snapshot.capture('s1', id, 'src/new.ts');

    await expect(backupExists('s1', 'r1', 'src/new.ts')).resolves.toBe(false);
  });

  it('同轮同文件只保留写前首份', async () => {
    await write('a.txt', 'v1');
    const id = await snapshot.begin('s1', 'r1');

    await snapshot.capture('s1', id, 'a.txt');
    await write('a.txt', 'v2');
    await snapshot.capture('s1', id, 'a.txt');

    await expect(readBackup('s1', 'r1', 'a.txt')).resolves.toBe('v1');
  });

  it('路径越界时静默跳过，不在工作区外落文件', async () => {
    const id = await snapshot.begin('s1', 'r1');

    await snapshot.capture('s1', id, '../escape.txt');

    await expect(backupExists('s1', 'r1', '../escape.txt')).resolves.toBe(false);
  });

  it('新 Run 开始时只保留最近 3 个快照目录', async () => {
    for (const runId of ['r1', 'r2', 'r3']) {
      await fs.mkdir(path.join(paths.snapshotsDir('s1'), runId), { recursive: true });
      await fs.utimes(
        path.join(paths.snapshotsDir('s1'), runId),
        new Date(2026, 0, Number(runId.slice(1))),
        new Date(2026, 0, Number(runId.slice(1))),
      );
    }

    await snapshot.begin('s1', 'r4');

    const remaining = (await fs.readdir(paths.snapshotsDir('s1'))).sort();
    expect(remaining).toEqual(['r2', 'r3', 'r4']);
  });

  it('启动清理遍历全部会话并保留最近 3 个', async () => {
    for (const runId of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      const dir = path.join(paths.snapshotsDir('s2'), runId);
      await fs.mkdir(dir, { recursive: true });
      const at = new Date(2026, 0, Number(runId.slice(1)));
      await fs.utimes(dir, at, at);
    }

    await cleanupAllSnapshots(paths, new NullLogger());

    const remaining = (await fs.readdir(paths.snapshotsDir('s2'))).sort();
    expect(remaining).toEqual(['r3', 'r4', 'r5']);
  });

  it('启动清理在 sessions 目录缺失时不抛错', async () => {
    await fs.rm(paths.sessionsDir(), { recursive: true, force: true });
    await expect(cleanupAllSnapshots(paths, new NullLogger())).resolves.toBeUndefined();
  });
});
