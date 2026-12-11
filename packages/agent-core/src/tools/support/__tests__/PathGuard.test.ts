import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PathGuard, PathGuardError } from '../PathGuard.js';

const expectError = async (p: Promise<unknown>, keyword: string) => {
  await expect(p).rejects.toThrowError(
    expect.objectContaining({
      constructor: PathGuardError,
      message: expect.stringContaining(keyword),
    }),
  );
};

describe('PathGuard', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'pathguard-test-'));
  const outside = join(tmpdir(), 'pathguard-test-outside.txt');
  const guard = new PathGuard(sandbox);

  beforeAll(() => {
    writeFileSync(join(sandbox, 'a.txt'), 'hello\n');
    mkdirSync(join(sandbox, 'symlinks'));
    symlinkSync(outside, join(sandbox, 'symlinks', 'out'));
    symlinkSync(join(sandbox, 'a.txt'), join(sandbox, 'symlinks', 'in'));
    mkdirSync(join(sandbox, '.agent'));
    writeFileSync(join(sandbox, '.agent', 'config.json'), '{"verify":"npm test"}\n');
    symlinkSync(join(sandbox, '.agent'), join(sandbox, 'symlinks', 'agent'));
    writeFileSync(outside, 'outside');
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(outside, { force: true });
  });

  it('项目根已归一化（macOS 符号链接段）', () => {
    const realRoot = guard.getProjectRoot();
    expect(realRoot === sandbox || realRoot.startsWith('/private/')).toBe(true);
  });

  it('相对路径解析为真实绝对路径', async () => {
    const ok = await guard.resolveAndValidate('a.txt');
    expect(ok).toBe(join(guard.getProjectRoot(), 'a.txt'));
  });

  it('内部相对跳转允许', async () => {
    const ok = await guard.resolveAndValidate('sub/../a.txt');
    expect(ok).toBe(join(guard.getProjectRoot(), 'a.txt'));
  });

  it('相对路径越界被拒', () => expectError(guard.resolveAndValidate('../x'), '超出项目目录范围'));
  it('绝对路径越界被拒', () => expectError(guard.resolveAndValidate('/etc/hosts'), '超出项目目录范围'));
  it('.git 访问被拒', () => expectError(guard.resolveAndValidate('.git/config'), '禁止访问 .git'));
  it('空路径被拒', () => expectError(guard.resolveAndValidate(''), '路径不能为空'));

  it('.agent 读取放行', async () => {
    const ok = await guard.resolveAndValidate('.agent/config.json');
    expect(ok).toBe(join(guard.getProjectRoot(), '.agent', 'config.json'));
  });

  it('.agent 写入被拒', () =>
    expectError(guard.resolveAndValidate('.agent/config.json', { write: true }), '禁止写入 .agent'));

  it('.agent 下新建文件同样被拒', () =>
    expectError(guard.resolveAndValidate('.agent/deep/new.json', { write: true }), '禁止写入 .agent'));

  it('指向 .agent 的符号链接写入被拒', () =>
    expectError(
      guard.resolveAndValidate('symlinks/agent/config.json', { write: true }),
      '禁止写入 .agent',
    ));

  it('不存在的路径走父目录校验后放行（写场景）', async () => {
    const notExist = await guard.resolveAndValidate('deep/new.txt');
    expect(notExist).toBe(join(guard.getProjectRoot(), 'deep', 'new.txt'));
  });

  it('错误带稳定 code 字段', async () => {
    await expect(guard.resolveAndValidate('.git/config')).rejects.toMatchObject({
      code: 'path_git_denied',
    });
    await expect(guard.resolveAndValidate('.agent/config.json', { write: true })).rejects.toMatchObject({
      code: 'path_agent_denied',
    });
    await expect(guard.resolveAndValidate('../x')).rejects.toMatchObject({
      code: 'path_out_of_root',
    });
  });

  it('指向项目外的符号链接被拒', () =>
    expectError(guard.resolveAndValidate('symlinks/out'), '符号链接指向项目外'));

  it('指向项目内的符号链接放行并解析到真实目标', async () => {
    const inside = await guard.resolveAndValidate('symlinks/in');
    expect(inside).toBe(join(guard.getProjectRoot(), 'a.txt'));
  });
});

describe('PathGuard 真实路径端口', () => {
  it('realpath 由注入端口提供，端口判定的逃逸会生效', async () => {
    const calls: string[] = [];
    const fake = {
      realpathSync: (p: string) => {
        calls.push(`sync:${p}`);
        return '/repo';
      },
      realpath: async (p: string) => {
        calls.push(`async:${p}`);
        // 模拟任意路径都被解析到项目外
        return '/outside/evil';
      },
    };

    const injected = new PathGuard('/repo', fake);
    expect(injected.getProjectRoot()).toBe('/repo');
    await expect(injected.resolveAndValidate('a.txt')).rejects.toThrowError(
      expect.objectContaining({ message: expect.stringContaining('符号链接指向项目外') }),
    );
    expect(calls[0]).toBe('sync:/repo');
    expect(calls).toContain(`async:${join('/repo', 'a.txt')}`);
  });
});
