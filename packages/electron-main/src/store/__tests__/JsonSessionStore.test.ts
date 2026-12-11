/**
 * JsonSessionStore 专项测试
 *
 * 通用语义由 session-store.contract.test.ts 与内存实现共用；
 * 本文件只覆盖磁盘特有行为：分区创建、失败语义、自愈、并发串行化与旧文件迁移。
 * 全部读写发生在 mkdtemp 临时目录。
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunRecord } from '@code-agent/agent-core';
import { SessionNotFoundError } from '@code-agent/agent-core';
import { JsonFileStore } from '../JsonFileStore.js';
import type { FileSystemLike } from '../JsonFileStore.js';
import { JsonSessionStore } from '../JsonSessionStore.js';
import type { StoredErrorKind } from '../schema.js';
import { StoragePaths } from '../StoragePaths.js';
import { makeMeta, makeRecord } from '../sessionStoreContract.testkit.js';

let root: string;
let paths: StoragePaths;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-json-session-'));
  paths = new StoragePaths(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function eio(): Error {
  return Object.assign(new Error('EIO: injected'), { code: 'EIO' });
}

function realFs(overrides: Partial<FileSystemLike> = {}): FileSystemLike {
  const base: FileSystemLike = {
    mkdir: (target, options) => fs.mkdir(target, options),
    readFile: (target, encoding) => fs.readFile(target, encoding),
    writeFile: (target, data, encoding) => fs.writeFile(target, data, encoding),
    rename: (from, to) => fs.rename(from, to),
    copyFile: (src, dest) => fs.copyFile(src, dest),
    rm: (target, options) => fs.rm(target, options),
    readdir: (target) => fs.readdir(target),
    stat: (target) => fs.stat(target),
    open: (target, flags) => fs.open(target, flags),
  };
  return { ...base, ...overrides };
}

/** 用真实 fs + 单点故障创建 store */
function brokenStore(predicate: (target: string) => boolean): JsonSessionStore {
  return new JsonSessionStore({
    paths,
    fileStore: new JsonFileStore({
      fs: realFs({
        writeFile: async (target, data, encoding) => {
          if (predicate(target)) throw eio();
          await fs.writeFile(target, data, encoding);
        },
      }),
    }),
  });
}

describe('分区与建会话', () => {
  it('create 建立 meta 与 runs/summaries/snapshots 分区', async () => {
    const store = new JsonSessionStore({ paths });
    await store.create(makeMeta('s1', 1));

    const meta = JSON.parse(
      await fs.readFile(paths.sessionMetaFile('s1'), 'utf8'),
    ) as { version: number; id: string };
    expect(meta.version).toBe(1);
    expect(meta.id).toBe('s1');

    for (const dir of [
      paths.runsDir('s1'),
      paths.summariesDir('s1'),
      paths.snapshotsDir('s1'),
    ]) {
      expect((await fs.stat(dir)).isDirectory()).toBe(true);
    }
  });

  it('scope.projectMemory 随会话落盘并原样读回', async () => {
    const store = new JsonSessionStore({ paths });
    await store.create({
      ...makeMeta('s-memory', 1),
      scope: {
        workspace: '/tmp/project',
        configSnapshot: { model: 'mock-model' },
        projectMemory: { sourcePath: 'AGENTS.md', content: '# 约定\n- 用 pnpm' },
      },
    });
    await store.create({
      ...makeMeta('s-oversized', 2),
      scope: {
        workspace: '/tmp/project',
        configSnapshot: {},
        projectMemory: { sourcePath: 'AGENTS.md', oversized: true },
      },
    });

    const loaded = await store.load('s-memory');
    expect(loaded.meta.scope.projectMemory).toEqual({
      sourcePath: 'AGENTS.md',
      content: '# 约定\n- 用 pnpm',
    });

    const oversized = await store.load('s-oversized');
    expect(oversized.meta.scope.projectMemory).toEqual({
      sourcePath: 'AGENTS.md',
      oversized: true,
    });
  });

  it('scope.verificationCommand 随会话落盘并原样读回', async () => {
    const store = new JsonSessionStore({ paths });
    await store.create({
      ...makeMeta('s-verify', 1),
      scope: {
        workspace: '/tmp/project',
        configSnapshot: { model: 'mock-model' },
        verificationCommand: 'pnpm test',
      },
    });

    const loaded = await store.load('s-verify');
    expect(loaded.meta.scope.verificationCommand).toBe('pnpm test');
  });

  it('未知会话的写操作抛 SessionNotFoundError，且不创建目录', async () => {
    const store = new JsonSessionStore({ paths });
    await expect(
      store.appendRunHeader('missing', {
        runId: 'run-1',
        index: 1,
        input: 'x',
        startedAt: 1,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);

    await expect(fs.stat(paths.sessionDir('missing'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('落盘失败语义', () => {
  it('header 已写、meta 写失败：抛错，load 自愈 runCount 并按 interrupted 收口', async () => {
    const healthy = new JsonSessionStore({ paths });
    await healthy.create(makeMeta('s1', 1));

    const broken = brokenStore((target) =>
      path.basename(target).startsWith('meta.json'),
    );
    await expect(
      broken.appendRunHeader('s1', {
        runId: 'run-1',
        index: 1,
        input: '列目录',
        startedAt: 100,
      }),
    ).rejects.toMatchObject({ code: 'write_failed' });

    const loaded = await healthy.load('s1');
    expect(loaded.meta.runCount).toBe(1);
    expect(loaded.meta.updatedAt).toBe(100);
    expect(loaded.runs).toEqual([
      {
        runId: 'run-1',
        index: 1,
        input: '列目录',
        startedAt: 100,
        endedAt: 100,
        outcome: { status: 'interrupted' },
        messages: [],
      },
    ]);
  });

  it('finalize 写失败：抛错，磁盘保留 header，恢复为 interrupted', async () => {
    const healthy = new JsonSessionStore({ paths });
    await healthy.create(makeMeta('s1', 1));
    const record: RunRecord = makeRecord();
    await healthy.appendRunHeader('s1', {
      runId: record.runId,
      index: record.index,
      input: record.input,
      startedAt: record.startedAt,
    });

    const broken = brokenStore((target) =>
      target.includes(`${path.sep}runs${path.sep}`),
    );
    await expect(broken.finalizeRun('s1', record)).rejects.toMatchObject({
      code: 'write_failed',
    });

    const loaded = await healthy.load('s1');
    expect(loaded.runs[0]?.outcome).toEqual({ status: 'interrupted' });
    expect(loaded.runs[0]?.messages).toEqual([]);
  });

  it('updateStatus 写失败：状态保持原值，不谎报成功', async () => {
    const healthy = new JsonSessionStore({ paths });
    await healthy.create(makeMeta('s1', 1));

    const broken = brokenStore((target) =>
      path.basename(target).startsWith('meta.json'),
    );
    await expect(broken.updateStatus('s1', 'closed', 30)).rejects.toMatchObject({
      code: 'write_failed',
    });

    const loaded = await healthy.load('s1');
    expect(loaded.meta.status).toBe('idle');
    expect(loaded.meta.updatedAt).toBe(1);
  });
});

describe('并发与迁移', () => {
  it('同一进程内并发 append 串行化，两条 header 都完整落盘', async () => {
    const store = new JsonSessionStore({ paths });
    await store.create(makeMeta('s1', 1));

    await Promise.all([
      store.appendRunHeader('s1', {
        runId: 'run-1',
        index: 1,
        input: '第一轮',
        startedAt: 100,
      }),
      store.appendRunHeader('s1', {
        runId: 'run-2',
        index: 2,
        input: '第二轮',
        startedAt: 200,
      }),
    ]);

    const loaded = await store.load('s1');
    expect(loaded.runs.map((run) => run.index)).toEqual([1, 2]);
    expect(loaded.meta.runCount).toBe(2);
    expect(loaded.meta.updatedAt).toBe(200);
  });

  it('无版本旧文件可被加载：补 version、消息 id 在返回时还原为运行时形状', async () => {
    await fs.mkdir(paths.runsDir('s-legacy'), { recursive: true });
    await fs.mkdir(paths.summariesDir('s-legacy'), { recursive: true });
    await fs.writeFile(
      paths.sessionMetaFile('s-legacy'),
      JSON.stringify({
        id: 's-legacy',
        scope: { workspace: '/tmp/project', configSnapshot: {} },
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        runCount: 0,
      }),
    );
    await fs.writeFile(
      paths.runFile('s-legacy', 't-legacy'),
      JSON.stringify({
        runId: 't-legacy',
        index: 1,
        input: '旧数据',
        messages: [{ role: 'user', content: '旧数据' }],
        outcome: { status: 'completed', steps: 1 },
        startedAt: 100,
        endedAt: 200,
      }),
    );

    const store = new JsonSessionStore({ paths });
    const loaded = await store.load('s-legacy');
    expect(loaded.meta.runCount).toBe(1);
    expect(loaded.runs[0]?.messages).toEqual([{ role: 'user', content: '旧数据' }]);
    expect(loaded.runs[0]?.outcome).toEqual({ status: 'completed', steps: 1 });
  });

  it('list 跳过非会话文件，不因杂项条目失败', async () => {
    const store = new JsonSessionStore({ paths });
    await store.create(makeMeta('s1', 1));
    await fs.writeFile(path.join(paths.sessionsDir(), 'notes.txt'), 'x');

    const metas = await store.list();
    expect(metas.map((meta) => meta.id)).toEqual(['s1']);
  });
});

describe('Run 扩展字段往返', () => {
  it('finalizeRun→load 完整带回扩展字段与九类错误字段', async () => {
    const store = new JsonSessionStore({ paths });
    await store.create(makeMeta('s1', 1));

    const kinds: StoredErrorKind[] = [
      'auth',
      'rate_limit',
      'server',
      'network',
      'bad_request',
      'context_limit',
      'stream_broken',
      'invalid_output',
      'aborted',
    ];
    const base = 1_700_000_000_000;
    const records: RunRecord[] = kinds.map((kind, i) => ({
      ...makeRecord(),
      runId: `run-${i + 1}`,
      index: i + 1,
      input: `input-${kind}`,
      startedAt: base + i,
      endedAt: base + i + 1,
      model: `model-${kind}`,
      usage: { inputTokens: 100 + i, outputTokens: 200 + i },
      steps: 3 + i,
      verification: {
        status: 'passed',
        command: 'pnpm check',
        exitCode: 0,
        verifiedAt: base + i + 2,
        output: `verified-${kind}`,
      },
      changeSet: {
        snapshotId: `snap-${i}`,
        files: ['src/a.ts', 'src/b.ts'],
      },
      outcome: {
        status: 'llmFailed',
        message: `failed-${kind}`,
        kind,
        retryable: kind !== 'auth',
        attempts: 2 + i,
        hint: `hint-${kind}`,
      },
    }));

    for (const record of records) {
      await store.finalizeRun('s1', record);
    }

    const loaded = await store.load('s1');
    expect(loaded.runs).toHaveLength(records.length);

    for (const [i, record] of records.entries()) {
      const run = loaded.runs.find((candidate) => candidate.runId === record.runId);
      expect(run).toEqual(record);
      expect(run?.model).toBe(record.model);
      expect(run?.usage).toEqual(record.usage);
      expect(run?.steps).toBe(record.steps);
      expect(run?.verification).toEqual(record.verification);
      expect(run?.changeSet).toEqual(record.changeSet);
      expect(run?.outcome).toEqual({
        status: 'llmFailed',
        message: `failed-${kinds[i]}`,
        kind: kinds[i],
        retryable: kinds[i] !== 'auth',
        attempts: 2 + i,
        hint: `hint-${kinds[i]}`,
      });
    }
  });
});
