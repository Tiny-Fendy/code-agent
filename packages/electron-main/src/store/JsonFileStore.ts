/**
 * JSON 文件存储：读 / 写 / 原子写 / 备份轮转 / 损坏恢复
 *
 * 写入策略：
 * 1. 写入同目录临时文件（`.tmp-<pid>-<uuid>`）并 fsync；
 * 2. 目标文件存在时先轮转为 `<file>.bak`；
 * 3. rename 覆盖目标（同目录 rename 在主流文件系统上原子）；
 * 4. 清理残留的临时文件（进程崩溃留下的）。
 *
 * 读取策略：
 * - 文件不存在返回 null（首次启动的正常路径）；
 * - 解析失败时回退 `.bak`：备份可解析则写回主文件并标记 `recovered`；
 * - 备份缺失或同样损坏时抛 `StoreCorruptError`，不静默降级。
 *
 * 并发：同一路径的写入串行化；读取不加锁——rename 保证读到的要么是旧文件、要么是新文件。
 */

import { randomUUID } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import path from 'node:path';
import {
  StoreCorruptError,
  StoreError,
  StoreReadError,
  StoreWriteError,
} from './errors.js';

/** JsonFileStore 用到的最小文件系统能力（测试可注入故障） */
export interface FileSystemLike {
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  writeFile(filePath: string, data: string, encoding: 'utf8'): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  copyFile(src: string, dest: string): Promise<void>;
  rm(filePath: string, options: { force: boolean; recursive?: boolean }): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  open(filePath: string, flags: 'r'): Promise<{ sync(): Promise<void>; close(): Promise<void> }>;
}

const nodeFileSystem: FileSystemLike = {
  mkdir: (dir, options) => nodeFs.mkdir(dir, options),
  readFile: (filePath, encoding) => nodeFs.readFile(filePath, encoding),
  writeFile: (filePath, data, encoding) => nodeFs.writeFile(filePath, data, encoding),
  rename: (oldPath, newPath) => nodeFs.rename(oldPath, newPath),
  copyFile: (src, dest) => nodeFs.copyFile(src, dest),
  rm: (filePath, options) => nodeFs.rm(filePath, options),
  readdir: (dir) => nodeFs.readdir(dir),
  open: (filePath, flags) => nodeFs.open(filePath, flags),
};

export interface JsonReadResult<T> {
  value: T;
  /** 主文件损坏、本次读取来自 `.bak` 并已写回 */
  recovered: boolean;
}

export interface JsonFileStoreOptions {
  fs?: FileSystemLike;
  /** 损坏恢复成功后的通知（用于宿主日志，不改变控制流） */
  onRecovered?: (info: { filePath: string; backupPath: string }) => void;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

export class JsonFileStore {
  private readonly fs: FileSystemLike;
  private readonly onRecovered?: JsonFileStoreOptions['onRecovered'];
  /** 每个路径一条串行链；链上只有已 resolve 的 gate，不会污染后续写入 */
  private readonly locks = new Map<string, Promise<void>>();

  constructor(options: JsonFileStoreOptions = {}) {
    this.fs = options.fs ?? nodeFileSystem;
    if (options.onRecovered) this.onRecovered = options.onRecovered;
  }

  /**
   * 读取 JSON
   *
   * @returns 文件不存在返回 null；否则返回值与是否经过备份恢复
   * @throws StoreReadError（非 ENOENT 的读取失败）/ StoreCorruptError（无法恢复）
   */
  async read<T>(filePath: string): Promise<JsonReadResult<T> | null> {
    let raw: string;
    try {
      raw = await this.fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (isEnoent(err)) return null;
      throw new StoreReadError(filePath, err);
    }

    try {
      return { value: JSON.parse(raw) as T, recovered: false };
    } catch (err) {
      return this.recover<T>(filePath, err);
    }
  }

  /** 原子写入；同一路径的并发写入按调用顺序串行执行 */
  async write(filePath: string, value: unknown): Promise<void> {
    let text: string;
    try {
      const serialized = JSON.stringify(value, null, 2);
      if (serialized === undefined) {
        throw new TypeError('值无法序列化为 JSON');
      }
      text = serialized;
    } catch (err) {
      throw new StoreWriteError(filePath, 'serialize', err);
    }

    await this.withLock(filePath, async () => {
      const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
      try {
        await this.fs.mkdir(path.dirname(filePath), { recursive: true });
        await this.fs.writeFile(tmpPath, text, 'utf8');
        await this.syncFile(tmpPath);
        await this.rotateBackup(filePath);
        await this.fs.rename(tmpPath, filePath);
        await this.syncDir(path.dirname(filePath));
        await this.cleanupTempFiles(filePath);
      } catch (err) {
        // 失败不留半截临时文件；原始目标文件保持不变
        await this.fs.rm(tmpPath, { force: true }).catch(() => undefined);
        if (err instanceof StoreError) throw err;
        throw new StoreWriteError(filePath, 'write', err);
      }
    });
  }

  /** 主文件损坏：回退 `.bak`，可解析则写回主文件 */
  private async recover<T>(
    filePath: string,
    parseError: unknown,
  ): Promise<JsonReadResult<T>> {
    const backupPath = `${filePath}.bak`;
    let backupRaw: string;
    try {
      backupRaw = await this.fs.readFile(backupPath, 'utf8');
    } catch (err) {
      if (isEnoent(err)) {
        throw new StoreCorruptError(filePath, 'JSON 解析失败，且没有可用备份', {
          cause: parseError,
          backupMissing: true,
        });
      }
      throw new StoreCorruptError(filePath, 'JSON 解析失败，且备份不可读', {
        cause: parseError,
        backupError: err,
      });
    }

    let parsed: T;
    try {
      parsed = JSON.parse(backupRaw) as T;
    } catch (backupParseError) {
      throw new StoreCorruptError(filePath, '主文件与备份均无法解析', {
        cause: parseError,
        backupError: backupParseError,
      });
    }

    try {
      await this.fs.copyFile(backupPath, filePath);
    } catch (restoreError) {
      throw new StoreCorruptError(filePath, '备份可解析，但写回主文件失败', {
        cause: restoreError,
        backupMissing: false,
      });
    }

    this.onRecovered?.({ filePath, backupPath });
    return { value: parsed, recovered: true };
  }

  /** 目标存在时复制为 `.bak`；首次写入（ENOENT）跳过 */
  private async rotateBackup(filePath: string): Promise<void> {
    try {
      await this.fs.copyFile(filePath, `${filePath}.bak`);
    } catch (err) {
      if (isEnoent(err)) return;
      throw new StoreWriteError(filePath, 'backup', err);
    }
  }

  /** fsync 尽力而为：失败不阻断写入（进程崩溃可恢复，掉电不在本层保证） */
  private async syncFile(filePath: string): Promise<void> {
    try {
      const handle = await this.fs.open(filePath, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // 部分平台/文件系统不支持，忽略
    }
  }

  private async syncDir(dir: string): Promise<void> {
    try {
      const handle = await this.fs.open(dir, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // Windows 等平台不支持目录句柄，忽略
    }
  }

  /** 清理本文件遗留的临时文件（上次写入中途崩溃的残留） */
  private async cleanupTempFiles(filePath: string): Promise<void> {
    const dir = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.tmp-`;
    try {
      const entries = await this.fs.readdir(dir);
      await Promise.all(
        entries
          .filter((name) => name.startsWith(prefix))
          .map((name) =>
            this.fs.rm(path.join(dir, name), { force: true }).catch(() => undefined),
          ),
      );
    } catch {
      // 清理失败不影响本次写入结果
    }
  }

  private async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
}
