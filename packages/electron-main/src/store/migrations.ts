/**
 * 存储 schema 迁移
 *
 * 机制：
 * - 每个文件顶层带 `version`；无 `version` 视为 0（引入版本号之前的旧文件）；
 * - 迁移按 `from → to` 顺序执行，链必须连续，不允许跳档；
 * - 当前 v1 只有一条：0 → 1（补版本号、为缺失 id 的消息分配稳定 id）。
 *
 * 迁移只做结构变换，不做 IO；调用方负责读写与备份。
 */

import { STORAGE_SCHEMA_VERSION } from './schema.js';

export interface Migration {
  readonly from: number;
  readonly to: number;
  readonly description: string;
  migrate(input: unknown): unknown;
}

export interface MigrationResult<T> {
  value: T;
  fromVersion: number;
  toVersion: number;
  /** 实际执行的迁移，形如 `0→1` */
  applied: string[];
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 识别文档版本；缺失视为 0，显式写了非法值则报错（不猜测） */
export function detectSchemaVersion(doc: unknown): number {
  if (!isRecord(doc) || !('version' in doc)) return 0;
  const version = doc.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new MigrationError(`非法的 schema version：${String(version)}`);
  }
  return version;
}

/** 0 → 1：旧文件补版本号；消息缺 id 时按 `runId:m<序号>` 补齐 */
export const baselineMigration: Migration = {
  from: 0,
  to: 1,
  description: '无版本 → v1（补 version、消息稳定 id）',
  migrate(input) {
    if (!isRecord(input)) {
      throw new MigrationError('迁移输入必须是对象');
    }
    const next: Record<string, unknown> = {
      ...input,
      version: STORAGE_SCHEMA_VERSION,
    };

    if (Array.isArray(input.messages)) {
      const runId = typeof input.runId === 'string' ? input.runId : 'legacy';
      next.messages = input.messages.map((message, index) => {
        if (!isRecord(message)) {
          throw new MigrationError('messages 中存在非对象元素');
        }
        const id = message.id;
        return {
          ...message,
          id: typeof id === 'string' && id.length > 0 ? id : `${runId}:m${index + 1}`,
        };
      });
    }

    return next;
  },
};

export const DEFAULT_MIGRATIONS: readonly Migration[] = [baselineMigration];

/**
 * 顺序执行迁移直到目标版本
 *
 * @throws MigrationError 版本高于目标、链缺失或结果版本不一致
 */
export function runMigrations<T = unknown>(
  doc: unknown,
  migrations: readonly Migration[] = DEFAULT_MIGRATIONS,
  targetVersion: number = STORAGE_SCHEMA_VERSION,
): MigrationResult<T> {
  const fromVersion = detectSchemaVersion(doc);

  const byFrom = new Map<number, Migration>();
  for (const migration of migrations) {
    if (migration.to <= migration.from) {
      throw new MigrationError(`迁移 ${migration.description} 的版本区间非法`);
    }
    if (byFrom.has(migration.from)) {
      throw new MigrationError(`存在重复的迁移起点 version=${migration.from}`);
    }
    byFrom.set(migration.from, migration);
  }

  if (fromVersion > targetVersion) {
    throw new MigrationError(
      `文档版本 ${fromVersion} 高于目标版本 ${targetVersion}，拒绝降级`,
    );
  }

  let current: unknown = doc;
  let version = fromVersion;
  const applied: string[] = [];

  while (version < targetVersion) {
    const migration = byFrom.get(version);
    if (!migration) {
      throw new MigrationError(`缺少从 version=${version} 出发的迁移`);
    }
    if (migration.to > targetVersion) {
      throw new MigrationError(
        `迁移 ${migration.description} 越过目标版本 ${targetVersion}`,
      );
    }
    current = migration.migrate(current);
    if (detectSchemaVersion(current) !== migration.to) {
      throw new MigrationError(
        `迁移 ${migration.description} 未把 version 更新为 ${migration.to}`,
      );
    }
    version = migration.to;
    applied.push(`${migration.from}→${migration.to}`);
  }

  return { value: current as T, fromVersion, toVersion: version, applied };
}
