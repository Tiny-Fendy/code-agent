/**
 * 验证命令识别与 `VerificationRecord` 落盘
 *
 * 判定规则（6.4 spec）：`run_command` 的实参命令**规范化后完全相等**才算法验证；
 * 退出码 0 → `passed`，非 0 → `failed`；两者都不改变 Run 终局。
 * 未命中或 scope 未配置时不写 `verification` 字段。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeProvider, collect, createHarness } from '../../../testkit/session.js';
import { LLMEventType } from '../../llm/LLMProvider.js';
import type { SessionScope } from '../types.js';

/** 首轮请求执行指定命令，第二轮给出收尾文本 */
function toolCallProvider(command: string): FakeProvider {
  return new FakeProvider(async function* (callIndex) {
    if (callIndex === 0) {
      yield {
        type: LLMEventType.MessageComplete,
        data: {
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'tc-verify', name: 'run_command', arguments: { command } }],
          },
          step: 1,
        },
      };
      return;
    }
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content: '完成' }, step: 1 },
    };
  });
}

describe('Session 验证记录', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'session-verify-'));
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  /** 在真实临时工作区跑一轮：执行 command，scope 中登记 confirmed */
  async function run(command: string, confirmed?: string) {
    const h = createHarness();
    const scope: SessionScope = {
      ...h.scope,
      workspace,
      ...(confirmed ? { verificationCommand: confirmed } : {}),
    };
    const session = await h.create({ scope });
    h.useProvider(session, toolCallProvider(command));

    const { result } = await collect(session.startRun('跑一下验证'));
    const loaded = await h.store.load(session.id);
    return { result, record: loaded.runs[0]! };
  }

  it('命中且退出码 0：记为 passed，Run 仍是 completed', async () => {
    const { result, record } = await run('echo hi', 'echo hi');

    expect(result.outcome).toMatchObject({ status: 'completed' });
    expect(result.verification).toMatchObject({
      status: 'passed',
      command: 'echo hi',
      exitCode: 0,
    });
    expect(record.verification).toMatchObject({
      status: 'passed',
      command: 'echo hi',
      exitCode: 0,
    });
    expect(record.verification?.output).toContain('退出码: 0');
    expect(record.outcome).toMatchObject({ status: 'completed' });
  });

  it('命中但退出码非 0：记为 failed，Run 仍为 completed', async () => {
    const { result, record } = await run('false', 'false');

    expect(result.outcome).toMatchObject({ status: 'completed' });
    expect(record.verification).toMatchObject({
      status: 'failed',
      command: 'false',
      exitCode: 1,
    });
    expect(record.outcome).toMatchObject({ status: 'completed' });
  });

  it('命令规范化后比较：多余空白不影响判定', async () => {
    const { record } = await run('echo   hi', '  echo  hi ');

    expect(record.verification).toMatchObject({ status: 'passed', exitCode: 0 });
    // 记录里保留实际执行的命令原文
    expect(record.verification?.command).toBe('echo   hi');
  });

  it('执行了其他命令不算验证，不写记录', async () => {
    const { record } = await run('echo hi', 'pnpm test');

    expect(record.verification).toBeUndefined();
  });

  it('scope 未配置验证命令时不写记录', async () => {
    const { record } = await run('echo hi');

    expect(record.verification).toBeUndefined();
  });

  it('本轮写文件时 RunResult 标记 filesChanged', async () => {
    const h = createHarness();
    const scope: SessionScope = { ...h.scope, workspace };
    const session = await h.create({ scope });
    h.useProvider(
      session,
      new FakeProvider(async function* (callIndex) {
        if (callIndex === 0) {
          yield {
            type: LLMEventType.MessageComplete,
            data: {
              message: {
                role: 'assistant',
                content: '',
                toolCalls: [
                  {
                    id: 'tc-write',
                    name: 'write_file',
                    arguments: { file_path: 'out.txt', content: 'hi' },
                  },
                ],
              },
              step: 1,
            },
          };
          return;
        }
        yield {
          type: LLMEventType.MessageComplete,
          data: { message: { role: 'assistant', content: '完成' }, step: 1 },
        };
      }),
    );

    const { result } = await collect(session.startRun('写个文件'));

    expect(result.filesChanged).toBe(true);
    expect(result.verification).toBeUndefined();
  });
});
