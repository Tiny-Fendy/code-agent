/**
 * 服务组装根测试（镜像 src/rpc/services/index.ts）
 *
 * 契约关注点：三个服务按 serviceName 注册、配置在注册前已预载、
 * 注册名缺失或漂移会由 Router 直接 fail fast（这里用假 Router 观测注册入参）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Logger, MainServices } from '@code-agent/contracts';
import type { RpcRouter } from '@code-agent/rpc/main';
import type { ChatServiceImpl } from '../ChatServiceImpl';
import type { ConfigServiceImpl } from '../ConfigServiceImpl';
import { JsonSessionStore } from '../../../store/JsonSessionStore';
import { StoragePaths } from '../../../store/StoragePaths';

// rpc/main 的 bindIpc 会 import electron；FileServiceImpl 也用 dialog
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (plain: string) => Buffer.from(plain, 'utf-8'),
    decryptString: (payload: Buffer) => payload.toString('utf-8'),
  },
}));
// 组装根会预热真实内核会话（不触网，但需要 agent-core 的导出完整可用）

import { registerServices } from '../';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'code-agent-register-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function createRouterStub() {
  const registerAll = vi.fn();
  const router = { registerAll } as unknown as RpcRouter<MainServices>;
  return { router, registerAll };
}

describe('registerServices', () => {
  it('按 serviceName 注册 config / chat / file / permissions 四个服务', async () => {
    const { router, registerAll } = createRouterStub();

    await registerServices(router, dir, logger);

    expect(registerAll).toHaveBeenCalledTimes(1);
    const instances = registerAll.mock.calls[0][0] as Array<{ serviceName: string }>;
    expect(instances.map((instance) => instance.serviceName)).toEqual([
      'config',
      'chat',
      'file',
      'permissions',
    ]);
  });

  it('注册前已预载磁盘配置（ChatService 同步构造 Agent 依赖缓存）', async () => {
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({ api: { model: 'preloaded-model' } }),
      'utf-8',
    );
    const { router, registerAll } = createRouterStub();

    await registerServices(router, dir, logger);

    const instances = registerAll.mock.calls[0][0] as ConfigServiceImpl[];
    await expect(instances[0].get()).resolves.toMatchObject({
      api: { model: 'preloaded-model' },
    });
  });

  it('启动时从磁盘恢复最近一个未关闭会话', async () => {
    const store = new JsonSessionStore({ paths: new StoragePaths(dir) });
    await store.create({
      id: 's-existing',
      scope: {
        workspace: '/tmp/restored-workspace',
        configSnapshot: { model: 'restored-model' },
      },
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      runCount: 0,
    });

    const { router, registerAll } = createRouterStub();
    await registerServices(router, dir, logger);

    const instances = registerAll.mock.calls[0][0] as Array<{ serviceName: string }>;
    const chat = instances.find((instance) => instance.serviceName === 'chat') as ChatServiceImpl;
    await expect(chat.getSession()).resolves.toMatchObject({
      sessionId: 's-existing',
      status: 'idle',
    });
  });

  it('已有会话损坏时回退新建，不阻断启动', async () => {
    const paths = new StoragePaths(dir);
    const store = new JsonSessionStore({ paths });
    await store.create({
      id: 's-bad',
      scope: { workspace: '/tmp/bad', configSnapshot: {} },
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      runCount: 0,
    });
    await store.appendRunHeader('s-bad', {
      runId: 't-bad',
      index: 1,
      input: 'x',
      startedAt: 2,
    });
    // 主文件损坏且无备份：list 读取 run 时抛 StoreCorruptError
    await writeFile(paths.runFile('s-bad', 't-bad'), '{broken', 'utf-8');

    const { router, registerAll } = createRouterStub();
    await expect(registerServices(router, dir, logger)).resolves.toBeUndefined();

    const instances = registerAll.mock.calls[0][0] as Array<{ serviceName: string }>;
    const chat = instances.find((instance) => instance.serviceName === 'chat') as ChatServiceImpl;
    const info = await chat.getSession();
    expect(info.sessionId).not.toBe('s-bad');
  });
});
