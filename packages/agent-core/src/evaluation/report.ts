/**
 * L3 结果汇总：解决率、平均步数、token、耗时
 *
 * 只做纯聚合，不判定对错；token 在 provider 未返回 usage 时为 null，
 * 汇总时排除 null 并在报告中显式标注，避免把「没有数据」当成 0。
 */

import type { RunObservation, TaskVerdict } from './types.js';

/** 单个任务的运行记录 */
export interface L3TaskRecord {
  taskId: string;
  verdict: TaskVerdict;
  observation: RunObservation;
}

/** 单任务摘要 */
export interface L3TaskSummary {
  taskId: string;
  passed: boolean;
  steps: number;
  tokens: number | null;
  durationMs: number;
  failedChecks: string[];
}

/** 整批摘要 */
export interface L3Summary {
  total: number;
  passed: number;
  /** 解决率：通过数 / 总数（0 条记录时为 0） */
  solveRate: number;
  avgSteps: number;
  /** 平均 token；全部无数据时为 null */
  avgTokens: number | null;
  avgDurationMs: number;
  /** token 有数据的任务数（用于判断均值的代表性） */
  tokenSampleCount: number;
  tasks: L3TaskSummary[];
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 聚合一批运行记录 */
export function summarizeRuns(records: L3TaskRecord[]): L3Summary {
  const tasks: L3TaskSummary[] = records.map(({ taskId, verdict, observation }) => ({
    taskId,
    passed: verdict.passed,
    steps: observation.steps,
    tokens: observation.tokenUsage,
    durationMs: observation.durationMs,
    failedChecks: verdict.checks.filter(check => !check.ok).map(check => check.id),
  }));

  const tokenSamples = tasks
    .map(task => task.tokens)
    .filter((tokens): tokens is number => tokens !== null);

  const passed = tasks.filter(task => task.passed).length;

  return {
    total: tasks.length,
    passed,
    solveRate: tasks.length === 0 ? 0 : passed / tasks.length,
    avgSteps: average(tasks.map(task => task.steps)),
    avgTokens: tokenSamples.length === 0 ? null : average(tokenSamples),
    avgDurationMs: average(tasks.map(task => task.durationMs)),
    tokenSampleCount: tokenSamples.length,
    tasks,
  };
}
