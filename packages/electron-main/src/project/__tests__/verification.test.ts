/**
 * 验证路径探测单测：优先级、CI 步骤提取与标记文件回退
 *
 * 探测是纯函数 + 注入只读端口，这里用内存文件表覆盖各层规则，
 * 不做真实工作区 IO（落盘读写见 verificationConfig.test.ts）。
 */

import { describe, expect, it } from 'vitest';
import {
  probeVerification,
  type WorkspaceReader,
} from '../verification';

/** 内存工作区：文件内容 + 目录条目 */
class MemoryReader implements WorkspaceReader {
  constructor(
    private readonly files: Record<string, string> = {},
    private readonly dirs: Record<string, string[]> = {},
  ) {}

  async readText(relativePath: string): Promise<string | null> {
    return this.files[relativePath] ?? null;
  }

  async exists(relativePath: string): Promise<boolean> {
    if (relativePath in this.files || relativePath in this.dirs) return true;
    return Object.keys(this.files).some((file) => file.startsWith(`${relativePath}/`));
  }

  async listDir(relativePath: string): Promise<string[]> {
    return this.dirs[relativePath] ?? [];
  }
}

const WORKFLOW_RUN = 'on: push\njobs:\n  test:\n    steps:\n      - run: pnpm install\n';

describe('probeVerification', () => {
  it('记忆层优先于 CI 与标记文件', async () => {
    const reader = new MemoryReader(
      {
        'AGENTS.md': '# 约定\n\n验证命令：`pnpm check`\n',
        '.github/workflows/ci.yml': `${WORKFLOW_RUN}      - run: pnpm test\n`,
        'package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
      },
      { '.github/workflows': ['ci.yml'] },
    );

    const result = await probeVerification(reader);
    expect(result[0]).toMatchObject({ command: 'pnpm check', source: 'memory' });
    // 记忆 > CI > 标记文件（无 lockfile 时标记文件按 npm 兜底）
    expect(result.map((item) => item.command)).toEqual(['pnpm check', 'pnpm test', 'npm test']);
    expect(result[1].source).toBe('ci');
    expect(result[2].source).toBe('marker');
  });

  it('CI 只认测试类步骤，跳过安装与构建', async () => {
    const reader = new MemoryReader(
      {
        '.github/workflows/ci.yml': [
          'jobs:',
          '  test:',
          '    steps:',
          '      - run: pnpm install',
          '      - run: pnpm build',
          '      - run: pnpm vitest run --coverage',
        ].join('\n'),
      },
      { '.github/workflows': ['ci.yml'] },
    );

    const result = await probeVerification(reader);
    expect(result).toEqual([
      {
        command: 'pnpm vitest run --coverage',
        source: 'ci',
        detail: '.github/workflows/ci.yml 中执行的测试步骤',
      },
    ]);
  });

  it('run: | 块中的命令同样被识别', async () => {
    const reader = new MemoryReader(
      {
        '.github/workflows/ci.yaml': [
          'steps:',
          '  - name: test',
          '    run: |',
          '      pnpm install',
          '      pnpm test',
        ].join('\n'),
      },
      { '.github/workflows': ['ci.yaml'] },
    );

    const result = await probeVerification(reader);
    expect(result[0]).toMatchObject({ command: 'pnpm test', source: 'ci' });
  });

  it('无记忆与 CI 时按锁定文件判定包管理器', async () => {
    const reader = new MemoryReader({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    });

    const result = await probeVerification(reader);
    expect(result).toEqual([
      {
        command: 'pnpm test',
        source: 'marker',
        detail: 'package.json 的 test 脚本（pnpm）',
      },
    ]);
  });

  it('package.json 没有 test 脚本时不产生 Node 建议', async () => {
    const reader = new MemoryReader({
      'package.json': JSON.stringify({ scripts: { build: 'tsc' } }),
    });

    expect(await probeVerification(reader)).toEqual([]);
  });

  it('多生态标记文件各自给出默认测试入口', async () => {
    const reader = new MemoryReader({
      'Cargo.toml': '[package]\nname = "demo"\n',
      'go.mod': 'module demo\n',
      'pytest.ini': '[pytest]\n',
    });

    const commands = (await probeVerification(reader)).map((item) => item.command);
    expect(commands).toEqual(['cargo test', 'go test ./...', 'pytest']);
  });

  it('同一命令只保留优先级最高的一条', async () => {
    const reader = new MemoryReader({
      'AGENTS.md': '验证命令：pnpm test\n',
      'package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    });

    const result = await probeVerification(reader);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('memory');
  });

  it('完全无信号时返回空建议（交给模型自选）', async () => {
    expect(await probeVerification(new MemoryReader())).toEqual([]);
  });
});
