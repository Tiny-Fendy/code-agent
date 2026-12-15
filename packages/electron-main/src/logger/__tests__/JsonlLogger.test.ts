/**
 * 文件日志
 *
 * 覆盖：JSONL 格式、级别过滤、脱敏、按大小轮转、按天数/总大小保留。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonlLogger } from '../JsonlLogger';

describe('JsonlLogger', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsonl-logger-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function lines(): Promise<Array<Record<string, unknown>>> {
    const names = (await fs.readdir(dir)).filter((name) => name.endsWith('.jsonl')).sort();
    const result: Array<Record<string, unknown>> = [];
    for (const name of names) {
      const text = await fs.readFile(path.join(dir, name), 'utf8');
      for (const line of text.split('\n')) {
        if (line.trim()) result.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
    return result;
  }

  it('按 JSONL 追加，包含时间、级别、消息与上下文', async () => {
    const logger = new JsonlLogger({ dir, now: () => Date.UTC(2026, 11, 15, 10, 0, 0) });
    logger.info('hello', { runId: 'r-1' });

    const entries = await lines();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: 'info',
      message: 'hello',
      context: { runId: 'r-1' },
    });
    expect(typeof entries[0]!.time).toBe('string');

    const names = await fs.readdir(dir);
    expect(names[0]).toMatch(/^app-\d{8}\.jsonl$/);
  });

  it('低于最小级别不落盘', async () => {
    const logger = new JsonlLogger({ dir, minLevel: 'warn' });
    logger.debug('ignored');
    logger.info('ignored');
    logger.warn('kept');

    const entries = await lines();
    expect(entries.map((entry) => entry.level)).toEqual(['warn']);
  });

  it('敏感键与形似密钥的文本被脱敏', async () => {
    const logger = new JsonlLogger({ dir });
    logger.error('调用失败 Bearer abc.def-123', {
      apiKey: 'sk-live-12345678',
      nested: { token: 'top-secret', name: 'visible', note: 'key=sk-abcdefgh123' },
    });

    const [entry] = await lines();
    const { context } = entry as { context: Record<string, unknown> };
    expect(context.apiKey).toBe('[REDACTED]');
    expect(context.nested).toMatchObject({ token: '[REDACTED]', name: 'visible' });
    expect(JSON.stringify(entry)).not.toContain('sk-live-12345678');
    expect(JSON.stringify(entry)).not.toContain('top-secret');
    expect(entry.message).toBe('调用失败 Bearer ***');
  });

  it('单文件超过上限切换到分片文件', async () => {
    const logger = new JsonlLogger({ dir, maxFileBytes: 120 });
    logger.info('first-line-padding-padding');
    logger.info('second-line-padding-padding');
    logger.info('third-line-padding-padding');

    const names = (await fs.readdir(dir)).sort();
    expect(names.length).toBeGreaterThan(1);
    for (const name of names) {
      expect(name).toMatch(/^app-\d{8}(-\d+)?\.jsonl$/);
    }
    expect(await lines()).toHaveLength(3);
  });

  it('启动时清理超过保留天数的日志', async () => {
    const now = Date.UTC(2026, 11, 15);
    const old = path.join(dir, 'app-20260101.jsonl');
    await fs.writeFile(old, '{}\n', 'utf8');
    const stamp = new Date(now - 10 * 24 * 60 * 60 * 1_000);
    await fs.utimes(old, stamp, stamp);

    new JsonlLogger({ dir, now: () => now });

    await expect(fs.access(old)).rejects.toThrow();
  });

  it('总大小超限时删除最旧文件', async () => {
    const now = Date.UTC(2026, 11, 15);
    const older = path.join(dir, 'app-20261213.jsonl');
    const newer = path.join(dir, 'app-20261214.jsonl');
    await fs.writeFile(older, 'x'.repeat(80), 'utf8');
    await fs.writeFile(newer, 'x'.repeat(80), 'utf8');
    await fs.utimes(older, new Date(now - 2 * 24 * 3600_000), new Date(now - 2 * 24 * 3600_000));
    await fs.utimes(newer, new Date(now - 24 * 3600_000), new Date(now - 24 * 3600_000));

    new JsonlLogger({ dir, now: () => now, maxTotalBytes: 100 });

    await expect(fs.access(older)).rejects.toThrow();
    await expect(fs.access(newer)).resolves.toBeUndefined();
  });
});
