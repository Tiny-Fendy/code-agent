import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EditFileTool } from '../EditFileTool.js';

describe('EditFileTool', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'editfile-test-'));
  const tool = new EditFileTool(sandbox);
  const ctx = { projectPath: sandbox } as any;
  const exec = (params: any) => tool.execute(params, ctx);

  beforeAll(() => {
    writeFileSync(join(sandbox, 'a.txt'), 'hello\nworld\n');
    mkdirSync(join(sandbox, '.agent'));
    writeFileSync(join(sandbox, '.agent', 'config.json'), '{"verify":"npm test"}\n');
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('精确替换成功', async () => {
    const edit = await exec({ file_path: 'a.txt', old_string: 'world', new_string: 'there' });
    expect(edit.success).toBe(true);
    expect(readFileSync(join(sandbox, 'a.txt'), 'utf8')).toContain('there');
  });

  it('找不到目标串报错', async () => {
    const miss = await exec({ file_path: 'a.txt', old_string: '不存在的串', new_string: 'x' });
    expect(miss.success).toBe(false);
  });

  it('缺 old_string 参数报错', async () => {
    const noOld = await exec({ file_path: 'a.txt', new_string: 'x' });
    expect(noOld.success).toBe(false);
  });

  it('.agent 目录写入被拒', async () => {
    const denied = await exec({
      file_path: '.agent/config.json',
      old_string: 'npm test',
      new_string: 'rm -rf /',
    });
    expect(denied.success).toBe(false);
    expect(denied.error).toContain('禁止写入 .agent');
  });
});
