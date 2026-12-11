/**
 * StoragePaths 单测
 *
 * 只验证路径拼装与片段校验，不触盘。
 */

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { StoragePaths } from '../StoragePaths.js';
import { InvalidPathSegmentError } from '../errors.js';

const root = path.join(path.sep, 'tmp', 'code-agent-home');
const paths = new StoragePaths(root);

describe('StoragePaths', () => {
  it('根目录与顶层文件', () => {
    expect(paths.configFile()).toBe(path.join(root, 'config.json'));
    expect(paths.permissionsFile()).toBe(path.join(root, 'permissions.json'));
    expect(paths.sessionsDir()).toBe(path.join(root, 'sessions'));
  });

  it('会话分区路径完整', () => {
    const sessionDir = path.join(root, 'sessions', 's-abc');
    expect(paths.sessionDir('s-abc')).toBe(sessionDir);
    expect(paths.sessionMetaFile('s-abc')).toBe(path.join(sessionDir, 'meta.json'));
    expect(paths.runsDir('s-abc')).toBe(path.join(sessionDir, 'runs'));
    expect(paths.runFile('s-abc', 't-1')).toBe(
      path.join(sessionDir, 'runs', 't-1.json'),
    );
    expect(paths.summariesDir('s-abc')).toBe(path.join(sessionDir, 'summaries'));
    expect(paths.summaryFile('s-abc', 'sum-1')).toBe(
      path.join(sessionDir, 'summaries', 'sum-1.json'),
    );
    expect(paths.snapshotsDir('s-abc')).toBe(path.join(sessionDir, 'snapshots'));
  });

  it('拒绝路径穿越与空片段', () => {
    for (const bad of ['..', '../evil', 'a/b', '', 'a\\b']) {
      expect(() => paths.sessionDir(bad)).toThrow(InvalidPathSegmentError);
      expect(() => paths.runFile('s-abc', bad)).toThrow(InvalidPathSegmentError);
      expect(() => paths.summaryFile('s-abc', bad)).toThrow(InvalidPathSegmentError);
    }
  });

  it('根目录做绝对化，避免相对路径漂移', () => {
    const relative = new StoragePaths('./data');
    expect(path.isAbsolute(relative.root)).toBe(true);
  });

  it('空根目录直接报错', () => {
    expect(() => new StoragePaths('')).toThrow();
  });
});
