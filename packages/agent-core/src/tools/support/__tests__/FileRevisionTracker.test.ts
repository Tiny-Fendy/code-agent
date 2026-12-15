/**
 * 文件修订基线（冲突检测）
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileRevisionTracker } from '../FileRevisionTracker.js';

describe('FileRevisionTracker', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revision-'));
    file = path.join(dir, 'a.txt');
    await fs.writeFile(file, 'v1\n', 'utf8');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('未变化时无冲突', async () => {
    const tracker = new FileRevisionTracker();
    await tracker.record(file, 'v1\n');

    await expect(tracker.check(file)).resolves.toBeNull();
  });

  it('读取后被外部修改：返回冲突与行级差异', async () => {
    const tracker = new FileRevisionTracker();
    await tracker.record(file, 'v1\n');
    await fs.writeFile(file, 'v1\nuser-edit\n', 'utf8');

    const conflict = await tracker.check(file);

    expect(conflict).toMatchObject({ reason: 'modified', path: file });
    expect(conflict?.baseline).toBe('v1\n');
    expect(conflict?.current).toBe('v1\nuser-edit\n');
  });

  it('读取后被删除：返回 deleted', async () => {
    const tracker = new FileRevisionTracker();
    await tracker.record(file, 'v1\n');
    await fs.rm(file);

    const conflict = await tracker.check(file);

    expect(conflict).toMatchObject({ reason: 'deleted' });
  });

  it('无基线时视为无冲突（未读取过的覆盖不受影响）', async () => {
    const tracker = new FileRevisionTracker();

    await expect(tracker.check(file)).resolves.toBeNull();
  });

  it('自身写入后刷新基线，不产生假冲突', async () => {
    const tracker = new FileRevisionTracker();
    await tracker.record(file, 'v1\n');
    await fs.writeFile(file, 'v2-self\n', 'utf8');
    await tracker.record(file, 'v2-self\n');

    await expect(tracker.check(file)).resolves.toBeNull();
  });
});
