import type { Logger } from '@code-agent/contracts';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonFileStore } from '../../../store/JsonFileStore';
import { StoragePaths } from '../../../store/StoragePaths';
import { PermissionsServiceImpl } from '../PermissionsServiceImpl';

let dir: string;
let paths: StoragePaths;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'code-agent-permissions-'));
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

function createService(logger: Logger = createLogger()): PermissionsServiceImpl {
  return new PermissionsServiceImpl({
    paths,
    store: new JsonFileStore(),
    logger,
  });
}

async function readPermissionsFile(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(paths.permissionsFile(), 'utf-8')) as Record<string, unknown>;
}

describe('PermissionsServiceImpl 加载与读取', () => {
  it('文件不存在时按空规则处理', async () => {
    const service = createService();
    await service.load();

    await expect(service.get()).resolves.toEqual({ allow: [], deny: [] });
    expect(service.getCached()).toEqual({ allow: [], deny: [] });
  });

  it('主文件损坏且无备份时回落空规则并告警', async () => {
    await writeFile(paths.permissionsFile(), '{ not json', 'utf-8');
    const logger = createLogger();
    const service = createService(logger);
    await service.load();

    await expect(service.get()).resolves.toEqual({ allow: [], deny: [] });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('读取到的规则按 deny 优先与控制流保护规范化', async () => {
    await writeFile(
      paths.permissionsFile(),
      JSON.stringify({ version: 1, allow: ['write_file', 'read_file'], deny: ['read_file', 'finish'] }),
      'utf-8',
    );
    const service = createService();
    await service.load();

    await expect(service.get()).resolves.toEqual({
      allow: ['write_file'],
      deny: ['read_file'],
    });
  });
});

describe('PermissionsServiceImpl 写入', () => {
  it('写入规范化后的规则并带版本号', async () => {
    const service = createService();
    await service.load();

    await service.set({ allow: ['write_file', ' write_file ', 'read_file'], deny: ['run_command'] });

    await expect(readPermissionsFile()).resolves.toEqual({
      version: 1,
      allow: ['read_file', 'write_file'],
      deny: ['run_command'],
    });
    await expect(service.get()).resolves.toEqual({
      allow: ['read_file', 'write_file'],
      deny: ['run_command'],
    });
  });

  it('重启后仍能读到已保存的规则', async () => {
    const first = createService();
    await first.load();
    await first.set({ allow: ['read_file'], deny: ['run_command'] });

    const second = createService();
    await second.load();

    await expect(second.get()).resolves.toEqual({
      allow: ['read_file'],
      deny: ['run_command'],
    });
  });

  it('getCached 返回副本，外部改写不影响后续判定', async () => {
    const service = createService();
    await service.load();
    await service.set({ allow: ['read_file'], deny: [] });

    const snapshot = service.getCached();
    snapshot.allow.push('run_command');

    await expect(service.get()).resolves.toEqual({ allow: ['read_file'], deny: [] });
  });

  it('getTools 透传工具清单；未装配 catalog 时返回空列表', async () => {
    const tools = [
      {
        name: 'read_file',
        description: '读取文件',
        readOnly: true,
        destructive: false,
        requiresConfirmation: false,
        protectedTool: false,
      },
    ];
    const withCatalog = new PermissionsServiceImpl({
      paths,
      store: new JsonFileStore(),
      logger: createLogger(),
      toolCatalog: () => tools,
    });
    await expect(withCatalog.getTools()).resolves.toEqual(tools);

    const withoutCatalog = createService();
    await expect(withoutCatalog.getTools()).resolves.toEqual([]);
  });
});
