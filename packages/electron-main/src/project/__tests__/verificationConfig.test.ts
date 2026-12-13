/**
 * `.agent/verification.json` 读写单测：往返、权限与损坏降级
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { VerificationConfig } from '@code-agent/contracts';
import {
  readVerificationConfig,
  verificationConfigPath,
  writeVerificationConfig,
} from '../verificationConfig';

const CONFIG: VerificationConfig = {
  version: 1,
  command: 'pnpm check',
  source: 'memory',
  confirmedAt: 1_700_000_000_000,
};

let workspace: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'verification-'));
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('verificationConfig', () => {
  it('文件缺失时返回 undefined（首次确认的正常路径）', async () => {
    await expect(readVerificationConfig(workspace)).resolves.toBeUndefined();
  });

  it('写入后可原样读回，目录与文件权限分别为 0700 / 0600', async () => {
    await writeVerificationConfig(workspace, CONFIG);

    await expect(readVerificationConfig(workspace)).resolves.toEqual(CONFIG);

    const dirStat = await fs.stat(path.join(workspace, '.agent'));
    const fileStat = await fs.stat(verificationConfigPath(workspace));
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
  });

  it('JSON 损坏时按未配置处理，不抛错', async () => {
    await writeVerificationConfig(workspace, CONFIG);
    await fs.writeFile(verificationConfigPath(workspace), '{ not json', 'utf8');

    await expect(readVerificationConfig(workspace)).resolves.toBeUndefined();
  });

  it('形状不符（版本不同 / 命令为空）时按未配置处理', async () => {
    await writeVerificationConfig(workspace, CONFIG);
    await fs.writeFile(
      verificationConfigPath(workspace),
      JSON.stringify({ ...CONFIG, version: 2 }),
      'utf8',
    );
    await expect(readVerificationConfig(workspace)).resolves.toBeUndefined();

    await fs.writeFile(
      verificationConfigPath(workspace),
      JSON.stringify({ ...CONFIG, command: '   ' }),
      'utf8',
    );
    await expect(readVerificationConfig(workspace)).resolves.toBeUndefined();
  });

  it('来源不在白名单内时按未配置处理（含已废弃的 override）', async () => {
    await writeVerificationConfig(workspace, CONFIG);
    await fs.writeFile(
      verificationConfigPath(workspace),
      JSON.stringify({ ...CONFIG, source: 'override' }),
      'utf8',
    );

    await expect(readVerificationConfig(workspace)).resolves.toBeUndefined();
  });
});
