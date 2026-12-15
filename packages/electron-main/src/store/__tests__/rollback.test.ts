/**
 * 变更回滚：有快照恢复、无快照删除，只处理 changeSet 内路径。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NullLogger } from '@code-agent/agent-core';
import { StoragePaths } from '../StoragePaths.js';
import { WorkspaceRollback } from '../rollback.js';

describe('WorkspaceRollback', () => {
  let root: string;
  let workspace: string;
  let paths: StoragePaths;
  let rollback: WorkspaceRollback;
  let snapshotDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'rollback-root-'));
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'rollback-ws-'));
    paths = new StoragePaths(root);
    rollback = new WorkspaceRollback({ paths, workspace, logger: new NullLogger() });
    snapshotDir = path.join(paths.snapshotsDir('s1'), 'r1');
    await fs.mkdir(snapshotDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });

  async function put(base: string, file: string, content: string): Promise<void> {
    const target = path.join(base, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }

  async function read(file: string): Promise<string> {
    return fs.readFile(path.join(workspace, file), 'utf8');
  }

  const changeSet = (files: string[]) => ({ snapshotId: 'r1', files });

  it('修改文件：恢复写前内容', async () => {
    await put(snapshotDir, 'a.txt', 'old\n');
    await put(workspace, 'a.txt', 'new\n');

    const result = await rollback.rollback({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['a.txt']),
    });

    expect(result.files).toEqual([{ path: 'a.txt', status: 'restored' }]);
    await expect(read('a.txt')).resolves.toBe('old\n');
  });

  it('新建文件：回滚即删除', async () => {
    await put(workspace, 'new.txt', 'hi\n');

    const result = await rollback.rollback({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['new.txt']),
    });

    expect(result.files).toEqual([{ path: 'new.txt', status: 'deleted' }]);
    await expect(fs.access(path.join(workspace, 'new.txt'))).rejects.toThrow();
  });

  it('删除文件：回滚恢复', async () => {
    await put(snapshotDir, 'gone.txt', 'bye\n');

    const result = await rollback.rollback({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['gone.txt']),
    });

    expect(result.files).toEqual([{ path: 'gone.txt', status: 'restored' }]);
    await expect(read('gone.txt')).resolves.toBe('bye\n');
  });

  it('指定文件时只回滚该文件', async () => {
    await put(snapshotDir, 'a.txt', 'old-a\n');
    await put(workspace, 'a.txt', 'new-a\n');
    await put(snapshotDir, 'b.txt', 'old-b\n');
    await put(workspace, 'b.txt', 'new-b\n');

    const result = await rollback.rollback({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['a.txt', 'b.txt']),
      files: ['a.txt'],
    });

    expect(result.files).toEqual([{ path: 'a.txt', status: 'restored' }]);
    await expect(read('a.txt')).resolves.toBe('old-a\n');
    await expect(read('b.txt')).resolves.toBe('new-b\n');
  });

  it('不在变更集内的路径被跳过', async () => {
    const result = await rollback.rollback({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['a.txt']),
      files: ['../escape.txt'],
    });

    expect(result.files).toEqual([
      { path: '../escape.txt', status: 'skipped', message: '不在本轮变更集内' },
    ]);
  });

  it('未指定 files 时回滚全部', async () => {
    await put(snapshotDir, 'a.txt', 'old-a\n');
    await put(workspace, 'a.txt', 'new-a\n');
    await put(workspace, 'new.txt', 'hi\n');

    const result = await rollback.rollback({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['a.txt', 'new.txt']),
    });

    expect(result.files.map((file) => file.status)).toEqual(['restored', 'deleted']);
    await expect(read('a.txt')).resolves.toBe('old-a\n');
  });
});
