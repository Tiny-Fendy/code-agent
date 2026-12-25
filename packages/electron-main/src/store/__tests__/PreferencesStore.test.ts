/**
 * 偏好存储：默认模式读取、回落与持久化
 *
 * 重点验证「坏文件不阻断启动」与「模式只影响新建会话的初始值」两条语义。
 */

import type { Logger } from '@code-agent/contracts';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonFileStore } from '../JsonFileStore';
import { StoragePaths } from '../StoragePaths';
import { PreferencesStore } from '../PreferencesStore';

let dir: string;
let paths: StoragePaths;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'code-agent-preferences-'));
  paths = new StoragePaths(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function createLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } satisfies Logger;
}

function createStore(logger: Logger = createLogger()): PreferencesStore {
  return new PreferencesStore({ paths, files: new JsonFileStore(), logger });
}

describe('PreferencesStore', () => {
  it('文件不存在时默认 build', async () => {
    const store = createStore();
    await store.load();

    expect(store.getCached()).toEqual({ defaultMode: 'build' });
  });

  it('保存后可重新读出 plan', async () => {
    const store = createStore();
    await store.load();
    await store.setDefaultMode('plan');

    const revived = createStore();
    await revived.load();
    expect(revived.getCached()).toEqual({ defaultMode: 'plan' });
  });

  it('落盘结构带版本号', async () => {
    const store = createStore();
    await store.load();
    await store.setDefaultMode('plan');

    const file = JSON.parse(await readFile(paths.preferencesFile(), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(file).toEqual({ version: 1, defaultMode: 'plan' });
  });

  it('未知模式回落默认值（坏数据不阻断启动）', async () => {
    await writeFile(
      paths.preferencesFile(),
      JSON.stringify({ version: 1, defaultMode: 'turbo' }),
      'utf-8',
    );
    const logger = createLogger();
    const store = createStore(logger);
    await store.load();

    expect(store.getCached()).toEqual({ defaultMode: 'build' });
  });

  it('文件损坏时回落默认值并告警', async () => {
    await writeFile(paths.preferencesFile(), '{ not json', 'utf-8');
    const logger = createLogger();
    const store = createStore(logger);
    await store.load();

    expect(store.getCached()).toEqual({ defaultMode: 'build' });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('同值重复保存不产生额外写入', async () => {
    const store = createStore();
    await store.load();
    await store.setDefaultMode('plan');
    const before = await readFile(paths.preferencesFile(), 'utf-8');

    await store.setDefaultMode('plan');

    expect(await readFile(paths.preferencesFile(), 'utf-8')).toBe(before);
  });

  it('getCached 返回副本，外部修改不污染缓存', async () => {
    const store = createStore();
    await store.load();

    const snapshot = store.getCached();
    snapshot.defaultMode = 'plan';

    expect(store.getCached().defaultMode).toBe('build');
  });
});
