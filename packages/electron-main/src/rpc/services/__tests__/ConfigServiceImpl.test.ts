/**
 * ConfigServiceImpl 测试（镜像 src/rpc/services/ConfigServiceImpl.ts）
 *
 * 契约关注点：默认配置兜底、部分字段合并、持久化往返、缓存副本隔离、
 * testConnection 的请求形状与失败语义，以及 apiKey 的三种存储场景：
 * 旧明文配置被接管、加密不可用回退明文、密文损坏。
 *
 * 使用真实临时目录，不 mock fs；加密用可控替身，不依赖系统钥匙串。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, type AppConfig } from '@code-agent/contracts';
import { StoragePaths } from '../../../store/StoragePaths';
import type { SecretCodec } from '../../../store/SecretCodec';
import { ConfigServiceImpl } from '../ConfigServiceImpl';

let dir: string;
let paths: StoragePaths;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'code-agent-config-'));
  paths = new StoragePaths(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function writeConfigFile(content: string): Promise<void> {
  await writeFile(paths.configFile(), content, 'utf-8');
}

async function readConfigFile(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(paths.configFile(), 'utf-8')) as Record<string, unknown>;
}

/** 递归列目录内所有文件，用于核查明文残留 */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) => {
      const target = path.join(root, entry.name);
      return entry.isDirectory() ? listFiles(target) : Promise.resolve([target]);
    }),
  );
  return files.flat();
}

/** 可识别的假密文：解码后必须以 `enc:` 开头，便于区分损坏密文 */
function encodeSecret(plain: string): string {
  return Buffer.from(`enc:${plain}`, 'utf-8').toString('base64');
}

function createCodec(available = true): SecretCodec {
  return {
    isAvailable: () => available,
    encrypt: (plain) => encodeSecret(plain),
    decrypt: (payload) => {
      const decoded = Buffer.from(payload, 'base64').toString('utf-8');
      if (!decoded.startsWith('enc:')) throw new Error('invalid cipher');
      return decoded.slice(4);
    },
  };
}

function createService(codec: SecretCodec = createCodec()): ConfigServiceImpl {
  return new ConfigServiceImpl({ paths, codec });
}

describe('ConfigServiceImpl 加载与缓存', () => {
  it('配置文件不存在时加载默认配置', async () => {
    const service = createService();
    await service.load();

    expect(await service.get()).toEqual(DEFAULT_CONFIG);
    await expect(service.getStatus()).resolves.toEqual({
      encryptionAvailable: true,
      apiKeyStorage: 'plaintext',
    });
  });

  it('配置文件缺字段时用默认值补齐，已有字段保持不变', async () => {
    await writeConfigFile(JSON.stringify({ api: { model: 'custom-model' } }));

    const service = createService();
    await service.load();

    const config = await service.get();
    expect(config.api.model).toBe('custom-model');
    expect(config.api.baseUrl).toBe(DEFAULT_CONFIG.api.baseUrl);
    expect(config.api.temperature).toBe(DEFAULT_CONFIG.api.temperature);
    expect(config.api.maxTokens).toBe(DEFAULT_CONFIG.api.maxTokens);
  });

  it('配置文件损坏时回落默认配置且不抛异常，状态标为不可读', async () => {
    await writeConfigFile('{ not-json');

    const service = createService();
    await service.load();

    expect(await service.get()).toEqual(DEFAULT_CONFIG);
    await expect(service.getStatus()).resolves.toMatchObject({
      apiKeyStorage: 'unreadable',
    });
  });

  it('get 返回副本，调用方修改结果不影响缓存', async () => {
    const service = createService();
    await service.load();

    const first = await service.get();
    first.api.model = 'mutated';
    first.api.apiKey = 'mutated';

    const second = await service.get();
    expect(second.api.model).toBe(DEFAULT_CONFIG.api.model);
    expect(second.api.apiKey).toBe(DEFAULT_CONFIG.api.apiKey);
  });

  it('set 补齐默认值并写入 v1 结构，新实例可读回（apiKey 为密文）', async () => {
    const service = createService();
    const partial = { api: { model: 'm1', apiKey: 'k1' } } as AppConfig;

    await service.set(partial);

    const onDisk = await readConfigFile();
    expect(onDisk.version).toBe(1);
    expect(onDisk.api).toEqual({
      ...DEFAULT_CONFIG.api,
      model: 'm1',
      apiKey: { scheme: 'safeStorage', value: encodeSecret('k1') },
    });
    await expect(service.getStatus()).resolves.toEqual({
      encryptionAvailable: true,
      apiKeyStorage: 'encrypted',
    });

    const reloaded = createService();
    await reloaded.load();
    expect(await reloaded.get()).toEqual({
      api: { ...DEFAULT_CONFIG.api, model: 'm1', apiKey: 'k1' },
    });
  });

  it('set 后 getCached 立即返回新值', async () => {
    const service = createService();
    await service.set({
      api: {
        ...DEFAULT_CONFIG.api,
        model: 'realtime',
      },
    });

    expect(service.getCached().api.model).toBe('realtime');
  });
});

describe('ConfigServiceImpl apiKey 存储', () => {
  it('接管旧明文配置：读出原值并原地改写为密文，不要求重新填写', async () => {
    await writeConfigFile(
      JSON.stringify({ api: { apiKey: 'legacy-key', model: 'legacy-model' } }),
    );

    const service = createService();
    await service.load();

    const config = await service.get();
    expect(config.api.apiKey).toBe('legacy-key');
    expect(config.api.model).toBe('legacy-model');
    await expect(service.getStatus()).resolves.toEqual({
      encryptionAvailable: true,
      apiKeyStorage: 'encrypted',
    });

    const expectedKey = { scheme: 'safeStorage', value: encodeSecret('legacy-key') };
    const onDisk = await readConfigFile();
    expect(onDisk.version).toBe(1);
    expect(onDisk.api).toMatchObject({ apiKey: expectedKey });

    // 旧明文不能残留在备份里
    const backup = JSON.parse(
      await readFile(`${paths.configFile()}.bak`, 'utf-8'),
    ) as Record<string, unknown>;
    expect(backup.api).toMatchObject({ apiKey: expectedKey });
    expect(JSON.stringify({ onDisk, backup })).not.toContain('legacy-key');
  });

  it('迁移完成后配置目录内不存在 apiKey 明文副本（含 .bak 与 tmp 残留）', async () => {
    const legacyKey = 'legacy-plain-secret';
    const legacyDoc = JSON.stringify({ api: { apiKey: legacyKey, model: 'old' } });

    await writeConfigFile(legacyDoc);
    // 旧实现不会写 .bak/tmp，但迁移必须覆盖这两种可能存在的残留
    await writeFile(`${paths.configFile()}.bak`, legacyDoc, 'utf-8');
    await writeFile(`${paths.configFile()}.tmp-9999-stale`, legacyDoc, 'utf-8');

    const service = createService();
    await service.load();

    const files = await listFiles(dir);
    for (const file of files) {
      expect(await readFile(file, 'utf-8')).not.toContain(legacyKey);
    }
    expect(files.some((file) => file.includes('.tmp-'))).toBe(false);
  });

  it('加密不可用时回退明文，并通过状态显式暴露', async () => {
    const service = new ConfigServiceImpl({ paths, codec: createCodec(false) });

    await service.set({
      api: { ...DEFAULT_CONFIG.api, apiKey: 'plain-key' },
    });

    const onDisk = await readConfigFile();
    expect(onDisk.api).toMatchObject({
      apiKey: { scheme: 'plain', value: 'plain-key' },
    });
    await expect(service.getStatus()).resolves.toEqual({
      encryptionAvailable: false,
      apiKeyStorage: 'plaintext',
    });

    const reloaded = new ConfigServiceImpl({ paths, codec: createCodec(false) });
    await reloaded.load();
    expect((await reloaded.get()).api.apiKey).toBe('plain-key');
  });

  it('加密可用但加密失败时抛错，不静默改写成明文', async () => {
    const codec: SecretCodec = {
      isAvailable: () => true,
      encrypt: () => {
        throw new Error('keychain locked');
      },
      decrypt: () => '',
    };
    const service = new ConfigServiceImpl({ paths, codec });

    await expect(
      service.set({ api: { ...DEFAULT_CONFIG.api, apiKey: 'k1' } }),
    ).rejects.toThrow('keychain locked');

    await expect(readFile(paths.configFile(), 'utf-8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('密文损坏时清空 apiKey 并标记 unreadable，不把密文当明文', async () => {
    await writeConfigFile(
      JSON.stringify({
        version: 1,
        api: {
          ...DEFAULT_CONFIG.api,
          apiKey: { scheme: 'safeStorage', value: 'broken-cipher' },
        },
      }),
    );

    const service = createService();
    await service.load();

    expect((await service.get()).api.apiKey).toBe('');
    const status = await service.getStatus();
    expect(status.encryptionAvailable).toBe(true);
    expect(status.apiKeyStorage).toBe('unreadable');
    expect(status.detail).toContain('无法解密');

    // 损坏密文保持原样，方便后续环境恢复或人工排查
    const onDisk = await readConfigFile();
    expect(onDisk.api).toMatchObject({
      apiKey: { scheme: 'safeStorage', value: 'broken-cipher' },
    });
  });
});

describe('ConfigServiceImpl.testConnection', () => {
  it('请求 {baseUrl}/models 并携带 Bearer 鉴权与超时信号', async () => {
    const service = createService();
    await service.set({
      api: {
        ...DEFAULT_CONFIG.api,
        baseUrl: 'https://example.com/v1/',
        apiKey: 'secret',
      },
    });

    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.testConnection()).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    // 末尾斜杠归一，避免拼出 //models
    expect(url).toBe('https://example.com/v1/models');
    expect(init.headers).toEqual({ Authorization: 'Bearer secret' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('HTTP 非 2xx 时返回状态码与状态文本', async () => {
    const service = createService();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized' }),
    );

    await expect(service.testConnection()).resolves.toEqual({
      ok: false,
      error: 'HTTP 401 Unauthorized',
    });
  });

  it('网络异常时把错误信息透出，不向上抛', async () => {
    const service = createService();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

    await expect(service.testConnection()).resolves.toEqual({
      ok: false,
      error: 'network down',
    });
  });

  it('非 Error 类型的异常也转成字符串错误信息', async () => {
    const service = createService();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue('boom'));

    await expect(service.testConnection()).resolves.toEqual({
      ok: false,
      error: 'boom',
    });
  });
});
