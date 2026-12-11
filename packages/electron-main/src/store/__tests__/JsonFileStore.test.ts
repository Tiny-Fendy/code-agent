/**
 * JsonFileStore 单测（含故障注入）
 *
 * 全部写盘发生在 mkdtemp 临时目录，绝不触碰真实 userData。
 *
 * 覆盖场景：
 * 1. 读写往返、缺文件返回 null、备份轮转；
 * 2. 写入中途崩溃留下的 tmp 残留（读取忽略、后续写入清理）；
 * 3. 目标文件被截断 / 非法 JSON（`.bak` 回退并写回）；
 * 4. `.bak` 缺失（明确 StoreCorruptError）；
 * 5. `.bak` 同样损坏（明确 StoreCorruptError 并保留备份错误）；
 * 6. 磁盘写入失败（rename 注入 EIO，原文件不被破坏、无 tmp 残留）；
 * 7. 并发写同一路径（串行化，最终文件与备份均为完整 JSON）。
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFileStore } from '../JsonFileStore.js';
import type { FileSystemLike } from '../JsonFileStore.js';
import { StoreCorruptError, StoreWriteError } from '../errors.js';

let dir: string;
let filePath: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-store-'));
  filePath = path.join(dir, 'nested', 'doc.json');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function listNames(targetDir: string): Promise<string[]> {
  try {
    return await fs.readdir(targetDir);
  } catch {
    return [];
  }
}

/** 基于真实 fs 的最小适配器，便于单点注入故障 */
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

describe('读写与备份轮转', () => {
  it('写入后能读回，父目录自动创建', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1, value: 'hi' });

    const result = await store.read<{ version: number; value: string }>(filePath);
    expect(result).toEqual({ value: { version: 1, value: 'hi' }, recovered: false });
  });

  it('文件不存在返回 null', async () => {
    const store = new JsonFileStore();
    await expect(store.read(path.join(dir, 'missing.json'))).resolves.toBeNull();
  });

  it('第二次写入把旧内容轮转为 .bak，首次写入不产生备份', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1 });
    expect(await listNames(path.dirname(filePath))).not.toContain('doc.json.bak');

    await store.write(filePath, { version: 2 });
    const backup = JSON.parse(await fs.readFile(`${filePath}.bak`, 'utf8')) as {
      version: number;
    };
    expect(backup.version).toBe(1);
  });

  it('循环引用等无法序列化的值明确报错', async () => {
    const store = new JsonFileStore();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(store.write(filePath, circular)).rejects.toMatchObject({
      code: 'write_failed',
      operation: 'serialize',
    });
  });
});

describe('故障注入：写入中途崩溃的 tmp 残留', () => {
  it('读取忽略残留 tmp，后续写入会清理', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1 });

    const staleTmp = `${filePath}.tmp-999-deadbeef`;
    await fs.writeFile(staleTmp, '{"version":1,"half":', 'utf8');

    const before = await store.read<{ version: number }>(filePath);
    expect(before?.value.version).toBe(1);

    await store.write(filePath, { version: 2 });
    const names = await listNames(path.dirname(filePath));
    expect(names.filter((name) => name.includes('.tmp-'))).toEqual([]);
  });
});

describe('故障注入：目标文件损坏', () => {
  it('主文件截断时从 .bak 恢复并写回', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1 });
    await store.write(filePath, { version: 2 });

    await fs.writeFile(filePath, '{"version":2,"trunca', 'utf8');

    const recovered = await store.read<{ version: number }>(filePath);
    expect(recovered).toEqual({ value: { version: 1 }, recovered: true });

    // 已写回主文件：再次读取不再需要恢复
    const again = await store.read<{ version: number }>(filePath);
    expect(again).toEqual({ value: { version: 1 }, recovered: false });
  });

  it('.bak 缺失时抛 StoreCorruptError 并标明备份缺失', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1 });
    await fs.writeFile(filePath, 'not-json', 'utf8');

    const error = await store.read(filePath).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(StoreCorruptError);
    const corrupt = error as StoreCorruptError;
    expect(corrupt.code).toBe('corrupt');
    expect(corrupt.backupMissing).toBe(true);
    expect(corrupt.filePath).toBe(filePath);
    expect(corrupt.backupPath).toBe(`${filePath}.bak`);
  });

  it('.bak 同样损坏时保留两份解析错误', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1 });
    await store.write(filePath, { version: 2 });
    await fs.writeFile(filePath, 'not-json', 'utf8');
    await fs.writeFile(`${filePath}.bak`, 'also-not-json', 'utf8');

    const error = await store.read(filePath).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(StoreCorruptError);
    const corrupt = error as StoreCorruptError;
    expect(corrupt.backupMissing).toBe(false);
    expect(corrupt.backupError).toBeDefined();
  });
});

describe('故障注入：磁盘写入失败', () => {
  it('rename 失败时原文件保持不变且无 tmp 残留', async () => {
    const store = new JsonFileStore();
    await store.write(filePath, { version: 1 });

    const failing = new JsonFileStore({
      fs: realFs({
        rename: async () => {
          throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        },
      }),
    });

    await expect(failing.write(filePath, { version: 2 })).rejects.toMatchObject({
      code: 'write_failed',
      operation: 'write',
    });

    const current = await store.read<{ version: number }>(filePath);
    expect(current?.value.version).toBe(1);

    const names = await listNames(path.dirname(filePath));
    expect(names.filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('目录创建失败时报 write_failed', async () => {
    const failing = new JsonFileStore({
      fs: realFs({
        mkdir: async () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        },
      }),
    });

    await expect(failing.write(filePath, { version: 1 })).rejects.toBeInstanceOf(
      StoreWriteError,
    );
  });
});

describe('故障注入：并发写同一路径', () => {
  it('并发写入串行化，最终文件与备份都是完整 JSON', async () => {
    const store = new JsonFileStore();
    const writes = Array.from({ length: 8 }, (_, index) =>
      store.write(filePath, { version: 1, order: index }),
    );
    await Promise.all(writes);

    const result = await store.read<{ order: number }>(filePath);
    expect(result?.recovered).toBe(false);
    expect(result?.value.order).toBe(7);

    const backup = JSON.parse(await fs.readFile(`${filePath}.bak`, 'utf8')) as {
      order: number;
    };
    expect(backup.order).toBe(6);

    const names = await listNames(path.dirname(filePath));
    expect(names.filter((name) => name.includes('.tmp-'))).toEqual([]);
  });
});
