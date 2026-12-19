/**
 * 权限规则的落盘形状与规范化
 *
 * 文件形状（`permissions.json`）：
 *   `{ version: 1, allow: string[], deny: string[] }`
 *
 * 规范化口径（写入与读取都走同一函数，保证内存与磁盘一致）：
 * - 只保留非空字符串，去首尾空白；
 * - 去重后按字典序排序，便于人工阅读与 diff；
 * - `deny` 优先：从 `allow` 中剔除同时出现在 deny 的工具；
 * - `finish` / `ask_user` 是控制流工具，不允许出现在 deny（见第九期 D-11.7）。
 */

import type { PermissionRules } from '@code-agent/contracts';
import { MigrationError, type Migration } from './migrations.js';

export const PERMISSIONS_SCHEMA_VERSION = 1;

/** 不允许被 deny 的控制流工具：deny 后 Run 无法收口 / 无法提问 */
export const PROTECTED_TOOLS = ['finish', 'ask_user'] as const;

export interface PermissionsFileV1 {
  version: number;
  allow: string[];
  deny: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把任意输入里的一列收成干净的字符串数组 */
function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name) seen.add(name);
  }
  return [...seen].sort();
}

/**
 * 规范化规则（纯函数，无 IO）
 *
 * 输入允许是任意形状：非数组字段按空处理，非字符串条目丢弃。
 */
export function normalizeRules(input: unknown): PermissionRules {
  const record = isRecord(input) ? input : {};
  const protectedSet = new Set<string>(PROTECTED_TOOLS);
  const deny = toStringList(record.deny).filter(name => !protectedSet.has(name));
  const denySet = new Set(deny);
  const allow = toStringList(record.allow).filter(name => !denySet.has(name));
  return { allow, deny };
}

/** 内存规则 → 落盘文档 */
export function toPermissionsFile(rules: PermissionRules): PermissionsFileV1 {
  const normalized = normalizeRules(rules);
  return {
    version: PERMISSIONS_SCHEMA_VERSION,
    allow: normalized.allow,
    deny: normalized.deny,
  };
}

/**
 * 0 → 1：无版本文件补 `version`，两列按字符串数组收敛
 *
 * 此前 `permissions.json` 从未被写入（第三期只建分区），因此该迁移只做形状兜底。
 */
export const permissionsMigration0to1: Migration = {
  from: 0,
  to: 1,
  description: 'permissions 无版本 → v1（补 version、两列收敛为字符串数组）',
  migrate(input) {
    if (!isRecord(input)) {
      throw new MigrationError('权限迁移输入必须是对象');
    }
    return {
      version: 1,
      allow: toStringList(input.allow),
      deny: toStringList(input.deny),
    };
  },
};

export const PERMISSIONS_MIGRATIONS: Migration[] = [permissionsMigration0to1];
