/**
 * 验证命令配置的落盘读写（宿主职责）
 *
 * 位置：`<workspace>/.agent/verification.json`。
 * 目录与文件权限收紧到 0700 / 0600：`.agent/` 是工具维护的状态目录，
 * 只由宿主写入（模型的写工具被 PathGuard 拒绝），不在仓库版本控制内。
 *
 * 写入采用「同目录临时文件 + rename」，避免半截 JSON 覆盖唯一一份配置；
 * 不保留 `.bak`——配置随时可由用户重新确认生成，且多一份副本只会扩大漂移面。
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { VerificationConfig, VerificationSource } from '@code-agent/contracts';

/** 状态目录名（同时是 PathGuard 的受保护目录） */
export const AGENT_DIR = '.agent';

/** 验证命令配置文件名 */
export const VERIFICATION_FILE = 'verification.json';

/** 配置形状版本：与 `VerificationConfig.version` 对应 */
const VERIFICATION_VERSION = 1;

/** 目录 / 文件权限：仅当前用户可读写 */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** 配置绝对路径 */
export function verificationConfigPath(workspace: string): string {
  return path.join(workspace, AGENT_DIR, VERIFICATION_FILE);
}

/** 合法的命令来源；与 `VerificationSource` 的联合成员一一对应 */
const VERIFICATION_SOURCES: ReadonlySet<VerificationSource> = new Set([
  'memory',
  'ci',
  'marker',
  'manual',
]);

/** 校验落盘形状；形状不符视为未配置（用户重新确认即可覆盖） */
function parseConfig(raw: unknown): VerificationConfig | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.version !== VERIFICATION_VERSION) return undefined;
  if (typeof value.command !== 'string' || !value.command.trim()) return undefined;
  if (typeof value.confirmedAt !== 'number') return undefined;
  if (typeof value.source !== 'string' || !VERIFICATION_SOURCES.has(value.source as VerificationSource)) {
    return undefined;
  }
  return {
    version: VERIFICATION_VERSION,
    command: value.command,
    source: value.source as VerificationSource,
    confirmedAt: value.confirmedAt,
  };
}

/**
 * 读取已确认的验证命令
 *
 * 文件缺失 / 内容损坏 / 形状不符都返回 undefined：调用方据此走「首次确认」。
 */
export async function readVerificationConfig(
  workspace: string,
): Promise<VerificationConfig | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(verificationConfigPath(workspace), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return parseConfig(parsed);
}

/** 写入验证命令（原子替换，权限 0700 / 0600） */
export async function writeVerificationConfig(
  workspace: string,
  config: VerificationConfig,
): Promise<void> {
  const dir = path.join(workspace, AGENT_DIR);
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  // mkdir 的 mode 受 umask 影响且对已存在目录不生效，显式收紧一次
  await fs.chmod(dir, DIR_MODE).catch(() => undefined);

  const target = verificationConfigPath(workspace);
  const tmp = path.join(dir, `.${VERIFICATION_FILE}.tmp-${process.pid}-${randomUUID()}`);
  try {
    await fs.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: FILE_MODE,
    });
    await fs.rename(tmp, target);
    await fs.chmod(target, FILE_MODE).catch(() => undefined);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
