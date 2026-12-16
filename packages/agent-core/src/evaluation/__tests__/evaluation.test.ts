/**
 * L3 判定与汇总的单元测试
 *
 * 判定只认命令退出码与轨迹事实，因此这里全部用构造观测，
 * 不跑真实命令、不依赖模型——L3 的真实运行由 scripts/l3/run.mjs 编排。
 */

import { describe, expect, it } from 'vitest';
import { judgeTask, readPathsOf, runCommandsOf } from '../judge.js';
import { summarizeRuns, type L3TaskRecord } from '../report.js';
import type { CommandOutcome, GoldenTask, RunObservation } from '../types.js';

const task: GoldenTask = {
  id: 'demo',
  title: '演示任务',
  commit: 'abc1234',
  prompt: '实现演示功能',
  targetTest: { path: 'src/demo.test.ts', command: 'vitest run src/demo.test.ts' },
  baselineCommand: 'pnpm check',
  trace: { mustRead: ['src/demo.ts'], mustRun: ['pnpm check'] },
};

const observation = (over: Partial<RunObservation> = {}): RunObservation => ({
  finished: true,
  status: 'finished',
  steps: 4,
  tokenUsage: null,
  durationMs: 1200,
  toolCalls: [
    { name: 'read_file', args: { path: 'src/demo.ts' } },
    { name: 'run_command', args: { command: 'pnpm check' } },
  ],
  ...over,
});

const ok: CommandOutcome = { exitCode: 0, output: 'all green' };
const fail = (output: string): CommandOutcome => ({ exitCode: 1, output });

describe('judgeTask', () => {
  it('全部满足：四条客观检查与两条轨迹事实都通过', () => {
    const verdict = judgeTask({ task, observation: observation(), targetTest: ok, baseline: ok });

    expect(verdict.passed).toBe(true);
    expect(verdict.checks.map(check => check.id)).toEqual([
      'agent-finished',
      'target-test',
      'no-regression',
      'trace-read:src/demo.ts',
      'trace-run:pnpm check',
    ]);
    expect(verdict.checks.every(check => check.ok)).toBe(true);
  });

  it('目标测试失败：不通过，详情带退出码与输出尾部', () => {
    const verdict = judgeTask({
      task,
      observation: observation(),
      targetTest: fail('FAIL src/demo.test.ts\nAssertionError: expected 1 to be 2'),
      baseline: ok,
    });

    const check = verdict.checks.find(item => item.id === 'target-test')!;
    expect(verdict.passed).toBe(false);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('exit=1');
    expect(check.detail).toContain('AssertionError');
  });

  it('原测试回归：不通过', () => {
    const verdict = judgeTask({
      task,
      observation: observation(),
      targetTest: ok,
      baseline: fail('FAIL src/other.test.ts'),
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.checks.find(item => item.id === 'no-regression')!.ok).toBe(false);
  });

  it('没读相关文件：轨迹断言不通过', () => {
    const verdict = judgeTask({
      task,
      observation: observation({ toolCalls: [{ name: 'run_command', args: { command: 'pnpm check' } }] }),
      targetTest: ok,
      baseline: ok,
    });

    const check = verdict.checks.find(item => item.id === 'trace-read:src/demo.ts')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('没有任何 read_file 调用');
  });

  it('没跑验证命令：轨迹断言不通过', () => {
    const verdict = judgeTask({
      task,
      observation: observation({ toolCalls: [{ name: 'read_file', args: { path: 'src/demo.ts' } }] }),
      targetTest: ok,
      baseline: ok,
    });

    const check = verdict.checks.find(item => item.id === 'trace-run:pnpm check')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('没有 run_command 调用');
  });

  it('模型未收尾或失败：agent-finished 不通过并带状态', () => {
    const verdict = judgeTask({
      task,
      observation: observation({ finished: false, status: 'maxSteps' }),
      targetTest: ok,
      baseline: ok,
    });

    const check = verdict.checks.find(item => item.id === 'agent-finished')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('maxSteps');
  });

  it('失败观测的 error 优先进入详情', () => {
    const verdict = judgeTask({
      task,
      observation: observation({ finished: false, status: 'llmFailed', error: '429 重试耗尽' }),
      targetTest: ok,
      baseline: ok,
    });

    expect(verdict.checks[0].detail).toBe('llmFailed：429 重试耗尽');
  });
});

describe('轨迹提取', () => {
  it('只取 read_file 的 path，忽略无参或非读工具', () => {
    const paths = readPathsOf(
      observation({
        toolCalls: [
          { name: 'read_file', args: { path: 'a.ts' } },
          { name: 'write_file', args: { path: 'b.ts' } },
          { name: 'read_file', args: {} },
        ],
      }),
    );

    expect(paths).toEqual(['a.ts']);
  });

  it('只取 run_command 的 command', () => {
    const commands = runCommandsOf(
      observation({
        toolCalls: [
          { name: 'run_command', args: { command: 'pnpm check' } },
          { name: 'run_command', args: {} },
        ],
      }),
    );

    expect(commands).toEqual(['pnpm check']);
  });
});

describe('summarizeRuns', () => {
  const record = (
    taskId: string,
    passed: boolean,
    over: Partial<RunObservation> = {},
  ): L3TaskRecord => ({
    taskId,
    verdict: {
      taskId,
      passed,
      checks: passed ? [] : [{ id: 'target-test', label: '目标测试通过', ok: false, detail: 'exit=1' }],
    },
    observation: observation({ steps: 2, durationMs: 1000, ...over }),
  });

  it('解决率与均值按任务数聚合', () => {
    const summary = summarizeRuns([
      record('a', true, { steps: 2, durationMs: 1000 }),
      record('b', true, { steps: 4, durationMs: 3000 }),
      record('c', false, { steps: 6, durationMs: 2000 }),
    ]);

    expect(summary.total).toBe(3);
    expect(summary.passed).toBe(2);
    expect(summary.solveRate).toBeCloseTo(2 / 3);
    expect(summary.avgSteps).toBe(4);
    expect(summary.avgDurationMs).toBe(2000);
    expect(summary.tasks.map(task => task.taskId)).toEqual(['a', 'b', 'c']);
  });

  it('token 无数据时为 null，而不是 0', () => {
    const summary = summarizeRuns([record('a', true), record('b', true)]);

    expect(summary.avgTokens).toBeNull();
    expect(summary.tokenSampleCount).toBe(0);
  });

  it('token 只对有数据的任务求均值', () => {
    const summary = summarizeRuns([
      record('a', true, { tokenUsage: 100 }),
      record('b', true, { tokenUsage: null }),
      record('c', false, { tokenUsage: 300 }),
    ]);

    expect(summary.avgTokens).toBe(200);
    expect(summary.tokenSampleCount).toBe(2);
  });

  it('失败任务带出未通过的检查项 id', () => {
    const summary = summarizeRuns([record('c', false)]);

    expect(summary.tasks[0].failedChecks).toEqual(['target-test']);
  });

  it('空记录：解决率 0，不做除零', () => {
    const summary = summarizeRuns([]);

    expect(summary).toMatchObject({
      total: 0,
      passed: 0,
      solveRate: 0,
      avgSteps: 0,
      avgDurationMs: 0,
      avgTokens: null,
    });
  });
});
