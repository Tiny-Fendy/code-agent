/**
 * 项目记忆读取测试
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROJECT_MEMORY_FILE,
  PROJECT_MEMORY_MAX_CHARS,
  readProjectMemory,
} from '../projectMemory';

describe('readProjectMemory', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'code-agent-memory-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('文件缺失或内容空白时返回 undefined', async () => {
    expect(await readProjectMemory(root)).toBeUndefined();

    await writeFile(path.join(root, PROJECT_MEMORY_FILE), '  \n ');
    expect(await readProjectMemory(root)).toBeUndefined();
  });

  it('正常内容按原样带回来源路径', async () => {
    await writeFile(path.join(root, PROJECT_MEMORY_FILE), '# 约定\n- 统一用 pnpm');

    expect(await readProjectMemory(root)).toEqual({
      sourcePath: 'AGENTS.md',
      content: '# 约定\n- 统一用 pnpm',
    });
  });

  it('达到上限仍注入，超过上限只标记 oversized 不带内容', async () => {
    await writeFile(path.join(root, PROJECT_MEMORY_FILE), 'a'.repeat(PROJECT_MEMORY_MAX_CHARS));
    expect(await readProjectMemory(root)).toEqual({
      sourcePath: 'AGENTS.md',
      content: 'a'.repeat(PROJECT_MEMORY_MAX_CHARS),
    });

    await writeFile(
      path.join(root, PROJECT_MEMORY_FILE),
      'a'.repeat(PROJECT_MEMORY_MAX_CHARS + 1),
    );
    expect(await readProjectMemory(root)).toEqual({
      sourcePath: 'AGENTS.md',
      oversized: true,
    });
  });
});
