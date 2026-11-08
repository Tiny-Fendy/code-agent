/**
 * config.json 的 v1 形状与迁移
 *
 * 与会话文件共用 `runMigrations` 机制，但迁移链独立：
 * config 的业务形状（api 字段 + 加密标记）与会话 Run 完全不同。
 *
 * 版本 0 = 引入版本号前的旧配置，`api.apiKey` 是明文 string。
 * 版本 1 起 `api.apiKey` 必须带显式标记：
 *   { scheme: 'plain', value: '<明文>' }
 *   { scheme: 'safeStorage', value: '<base64 密文>' }
 * 标记用于避免重复加密，也用于把"密文损坏/环境不可解密"与"明文配置"区分开。
 */

import type { AppConfig } from '@code-agent/contracts';
import { MigrationError } from './migrations.js';
import type { Migration } from './migrations.js';

export const CONFIG_SCHEMA_VERSION = 1;

export type ApiKeyScheme = 'plain' | 'safeStorage';

/** 落盘的 API Key：scheme 是唯一可信来源，不靠内容猜测 */
export interface StoredApiKey {
  scheme: ApiKeyScheme;
  /** plain 为明文；safeStorage 为 base64 密文 */
  value: string;
}

export interface ConfigApiV1 {
  baseUrl: string;
  apiKey: StoredApiKey;
  model: string;
  temperature: number;
  maxTokens: number;
}

export interface ConfigFileV1 {
  version: number;
  api: ConfigApiV1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStoredApiKey(value: unknown): value is StoredApiKey {
  if (!isRecord(value)) return false;
  const scheme = value.scheme;
  return (
    (scheme === 'plain' || scheme === 'safeStorage') &&
    typeof value.value === 'string'
  );
}

/**
 * 0 → 1：旧明文 apiKey 包成 `{ scheme: 'plain', value }`，并补版本号
 *
 * - 已是标记结构的文件（例如部分迁移过的数据）不重复包装；
 * - 缺失/非法 apiKey 归一为空的明文，交给上层用默认值补齐。
 */
export const configMigration0to1: Migration = {
  from: 0,
  to: 1,
  description: 'config 无版本 → v1（apiKey 加加密标记）',
  migrate(input) {
    if (!isRecord(input)) {
      throw new MigrationError('配置迁移输入必须是对象');
    }
    const api = isRecord(input.api) ? input.api : {};
    const current = api.apiKey;
    const apiKey: StoredApiKey = isStoredApiKey(current)
      ? current
      : { scheme: 'plain', value: typeof current === 'string' ? current : '' };

    return {
      ...input,
      version: CONFIG_SCHEMA_VERSION,
      api: { ...api, apiKey },
    };
  },
};

export const CONFIG_MIGRATIONS: readonly Migration[] = [configMigration0to1];

/** 运行时配置 → 落盘 API Key（scheme 由调用方按加密可用性决定） */
export function toStoredApiKey(
  apiKey: string,
  scheme: ApiKeyScheme,
  encrypt: (plain: string) => string,
): StoredApiKey {
  return scheme === 'safeStorage'
    ? { scheme, value: encrypt(apiKey) }
    : { scheme: 'plain', value: apiKey };
}

/** 运行时配置 → v1 文档（apiKey 由调用方先编码） */
export function toConfigFile(
  config: AppConfig,
  apiKey: StoredApiKey,
): ConfigFileV1 {
  return {
    version: CONFIG_SCHEMA_VERSION,
    api: {
      baseUrl: config.api.baseUrl,
      apiKey,
      model: config.api.model,
      temperature: config.api.temperature,
      maxTokens: config.api.maxTokens,
    },
  };
}
