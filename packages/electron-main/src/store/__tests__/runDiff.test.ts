/**
 * 变更差异读取：快照侧为变更前，工作区当前为变更后。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NullLogger } from '@code-agent/agent-core';
import { StoragePaths } from '../StoragePaths.js';
import { WorkspaceRunDiff, unifiedDiff } from '../runDiff.js';

describe('WorkspaceRunDiff', () => {
  let root: string;
  let workspace: string;
  let paths: StoragePaths;
  let reader: WorkspaceRunDiff;
  let snapshotDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'rundiff-root-'));
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'rundiff-ws-'));
    paths = new StoragePaths(root);
    reader = new WorkspaceRunDiff({ paths, workspace, logger: new NullLogger() });
    snapshotDir = path.join(paths.snapshotsDir('s1'), 'r1');
    await fs.mkdir(snapshotDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });

  const changeSet = (files: string[]) => ({ snapshotId: 'r1', files });

  async function put(base: string, file: string, content: string | Buffer): Promise<void> {
    const target = path.join(base, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }

  it('修改文件：输出 - / + 行级差异', async () => {
    await put(snapshotDir, 'a.txt', 'const b = 2\n');
    await put(workspace, 'a.txt', 'const b = 3\n');

    const result = await reader.read({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['a.txt']),
    });

    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ path: 'a.txt', status: 'modified' });
    expect(result.files[0]?.diff).toContain('- const b = 2');
    expect(result.files[0]?.diff).toContain('+ const b = 3');
  });

  it('新建文件：状态 added', async () => {
    await put(workspace, 'new.txt', 'hello\n');

    const result = await reader.read({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['new.txt']),
    });

    expect(result.files[0]).toMatchObject({ path: 'new.txt', status: 'added' });
    expect(result.files[0]?.diff).toContain('+ hello');
  });

  it('删除文件：状态 deleted', async () => {
    await put(snapshotDir, 'gone.txt', 'bye\n');

    const result = await reader.read({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['gone.txt']),
    });

    expect(result.files[0]).toMatchObject({ path: 'gone.txt', status: 'deleted' });
    expect(result.files[0]?.diff).toContain('- bye');
  });

  it('二进制文件只标记 binary，不输出 diff', async () => {
    await put(snapshotDir, 'bin.dat', Buffer.from([0, 1, 2]));
    await put(workspace, 'bin.dat', Buffer.from([0, 3, 4]));

    const result = await reader.read({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['bin.dat']),
    });

    expect(result.files[0]).toMatchObject({ path: 'bin.dat', binary: true });
    expect(result.files[0]?.diff).toBeUndefined();
  });

  it('超出大小上限时标记 truncated', async () => {
    const big = 'x'.repeat(1_100_000);
    await put(snapshotDir, 'big.txt', big);
    await put(workspace, 'big.txt', `${big}y`);

    const result = await reader.read({
      sessionId: 's1',
      runId: 'r1',
      changeSet: changeSet(['big.txt']),
    });

    expect(result.files[0]).toMatchObject({ path: 'big.txt', truncated: true });
    expect(result.files[0]?.diff).toBeUndefined();
  });

  it('无变更集文件时返回空列表', async () => {
    const result = await reader.read({ sessionId: 's1', runId: 'r1', changeSet: changeSet([]) });

    expect(result).toEqual({ sessionId: 's1', runId: 'r1', files: [] });
  });
});

describe('unifiedDiff', () => {
  it('相同内容不输出差异行', () => {
    const result = unifiedDiff('a\nb\n', 'a\nb\n');

    expect(result.text).toBe('');
    expect(result.truncated).toBe(false);
  });

  it('保留变化点附近上下文', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8'].join('\n');
    const after = ['1', '2', '3', '4', 'X', '6', '7', '8'].join('\n');

    const result = unifiedDiff(before, after);

    expect(result.text).toContain('- 5');
    expect(result.text).toContain('+ X');
    expect(result.text).toContain('  4');
  });
});
