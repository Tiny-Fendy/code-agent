import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunCommandTool } from '../RunCommandTool.js';

describe('RunCommandTool', () => {
  let sandbox: string;
  let tool: RunCommandTool;

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'runcommand-test-'));
    tool = new RunCommandTool(sandbox);
  });

  afterEach(async () => {
    await rm(sandbox, { recursive: true, force: true });
  });

  const exec = (params: any, extra: Record<string, any> = {}) =>
    tool.execute(params, { projectPath: sandbox, ...extra });

  it('正常命令返回输出与退出码', async () => {
    const ok = await exec({ command: 'echo hi' });
    expect(ok.success).toBe(true);
    expect(ok.content).toContain('hi');
    expect(ok.content).toContain('退出码: 0');
  });

  it('元数据：destructive、自行收口中断', () => {
    expect(tool.destructive).toBe(true);
    expect(tool.abortMode).toBe('self');
    expect(tool.truncate).toBe('tail');
    expect(tool.maxResultSizeChars).toBe(10_000);
  });

  it('非零退出码作为观察结果返回（非 error）', async () => {
    const nonzero = await exec({ command: 'exit 3' });
    expect(nonzero.success).toBe(true);
    expect(nonzero.content).toContain('退出码: 3');
  });

  it('空命令拒绝执行', async () => {
    const empty = await exec({ command: '' });
    expect(empty.success).toBe(false);
  });

  it('灾难性命令被黑名单拒绝且不执行', async () => {
    const dangerous = [
      'rm -rf /',
      'sudo rm -rf ~',
      'rm -rf $HOME/*',
      'mkfs.ext4 /dev/sda',
      'dd if=/dev/zero of=/dev/sda',
      ':(){ :|:& };:',
    ];
    for (const command of dangerous) {
      const blocked = await exec({ command });
      expect(blocked.success, command).toBe(false);
      expect(blocked.content, command).toBe('');
      expect(blocked.error, command).toContain('命令被安全策略拒绝');
    }
  });

  it('超长输出保留尾部，退出码放在最后', async () => {
    const result = await exec({ command: 'seq 1 20000' });
    expect(result.success).toBe(true);
    expect(result.content).toContain('20000');
    expect(result.content).not.toContain('1\n2\n3');
    expect(result.content.endsWith('退出码: 0')).toBe(true);
  });

  it('超限输出落盘并返回相对路径', async () => {
    const result = await exec({ command: 'seq 1 20000' }, { toolCallId: 'call_abc-123' });
    expect(result.success).toBe(true);
    expect(result.content).toContain('.code-agent/tool-results/');

    const file = join(sandbox, '.code-agent', 'tool-results', 'call_abc-123.log');
    const info = await stat(file);
    expect(info.size).toBeGreaterThan(10_000);
    expect((await readFile(file, 'utf8')).length).toBeGreaterThan(10_000);
    if (process.platform !== 'win32') {
      expect(info.mode & 0o777).toBe(0o600);
    }
  });

  it('子进程只继承白名单环境变量', async () => {
    const previous = process.env.CODE_AGENT_TEST_SECRET;
    process.env.CODE_AGENT_TEST_SECRET = 'secret';
    try {
      const secret = await exec({ command: 'printenv CODE_AGENT_TEST_SECRET' });
      expect(secret.content).not.toContain('secret');

      const pathEnv = process.env.PATH ?? '';
      expect(pathEnv.length).toBeGreaterThan(0);
      const pathResult = await exec({ command: 'printenv PATH' });
      expect(pathResult.content).toContain(pathEnv);
    } finally {
      if (previous === undefined) delete process.env.CODE_AGENT_TEST_SECRET;
      else process.env.CODE_AGENT_TEST_SECRET = previous;
    }
  });

  it('CODE_AGENT_ENV_ALLOW 可补充允许的变量', async () => {
    const previousAllow = process.env.CODE_AGENT_ENV_ALLOW;
    const previousExtra = process.env.MY_EXTRA;
    process.env.CODE_AGENT_ENV_ALLOW = 'MY_EXTRA';
    process.env.MY_EXTRA = 'ok';
    try {
      const result = await exec({ command: 'printenv MY_EXTRA' });
      expect(result.content).toContain('ok');
    } finally {
      if (previousAllow === undefined) delete process.env.CODE_AGENT_ENV_ALLOW;
      else process.env.CODE_AGENT_ENV_ALLOW = previousAllow;
      if (previousExtra === undefined) delete process.env.MY_EXTRA;
      else process.env.MY_EXTRA = previousExtra;
    }
  });

  it('执行中 abort 会终止进程组并返回 interrupted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      const result = await tool.execute(
        { command: 'sleep 30' },
        { projectPath: sandbox, signal: controller.signal },
      );
      expect(Date.now() - started).toBeLessThan(2000);
      expect(result.interrupted).toBe(true);
      expect(result.success).toBe(false);
      expect(result.error ?? '').toContain('中断');
    } finally {
      clearTimeout(timer);
    }
  });

  it('已 abort 的命令不启动', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await tool.execute(
      { command: 'echo hi' },
      { projectPath: sandbox, signal: controller.signal },
    );
    expect(result.success).toBe(false);
    expect(result.interrupted).toBe(true);
    expect(result.error ?? '').toContain('未启动');
  });

  it('cwd 越界被拦截', async () => {
    const escape = await exec({ command: 'echo hi', cwd: '../../index.js' });
    expect(escape.success).toBe(false);
  });

  it('超时命令被终止并标注', async () => {
    const t0 = Date.now();
    const timeout = await exec({ command: 'sleep 3', timeout_ms: 300 });
    expect(timeout.success).toBe(true);
    expect(timeout.content).toContain('命令超时');
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
