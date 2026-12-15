/**
 * 写工具接入冲突检测：读后外部修改 → 写前拦截，不覆盖。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileRevisionTracker } from '../../support/FileRevisionTracker.js';
import { ReadFileTool } from '../ReadFileTool.js';
import { WriteFileTool } from '../WriteFileTool.js';
import { EditFileTool } from '../EditFileTool.js';

describe('写工具冲突检测', () => {
  let dir: string;
  let file: string;
  let tracker: FileRevisionTracker;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-conflict-'));
    file = path.join(dir, 'a.txt');
    await fs.writeFile(file, 'v1\n', 'utf8');
    tracker = new FileRevisionTracker();
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const ctx = () => ({ projectPath: dir });

  async function readThroughTool(): Promise<void> {
    const read = new ReadFileTool(dir, tracker);
    const result = await read.execute({ file_path: 'a.txt' }, ctx());
    expect(result.success).toBe(true);
  }

  it('读取后外部修改：write_file 被拦截并给出差异', async () => {
    await readThroughTool();
    await fs.writeFile(file, 'v1\nuser-edit\n', 'utf8');

    const write = new WriteFileTool(dir, tracker);
    const result = await write.execute({ file_path: 'a.txt', content: 'agent\n' }, ctx());

    expect(result.success).toBe(false);
    expect(result.error).toContain('已被外部修改');
    expect(result.error).toContain('+ user-edit');
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('v1\nuser-edit\n');
  });

  it('读取后外部修改：edit_file 被拦截', async () => {
    await readThroughTool();
    await fs.writeFile(file, 'v1\nuser-edit\n', 'utf8');

    const edit = new EditFileTool(dir, tracker);
    const result = await edit.execute(
      { file_path: 'a.txt', old_string: 'v1', new_string: 'agent' },
      ctx(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('已被外部修改');
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('v1\nuser-edit\n');
  });

  it('自身连续写入不产生假冲突', async () => {
    await readThroughTool();
    const write = new WriteFileTool(dir, tracker);

    const first = await write.execute({ file_path: 'a.txt', content: 'v2\n' }, ctx());
    const second = await write.execute({ file_path: 'a.txt', content: 'v3\n' }, ctx());

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('v3\n');
  });

  it('未读取过的新文件写入不受影响', async () => {
    const write = new WriteFileTool(dir, tracker);

    const result = await write.execute({ file_path: 'new.txt', content: 'hi\n' }, ctx());

    expect(result.success).toBe(true);
  });
});
