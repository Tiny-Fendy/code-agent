/**
 * L3 golden task harness 的纯逻辑出口
 *
 * 只包含数据结构、判定与汇总；任务集在 scripts/l3/tasks/，
 * 编排（worktree、模型调用、命令执行）在 scripts/l3/run.mjs。
 */

export type {
  CommandOutcome,
  GoldenTask,
  JudgeCheck,
  JudgeInput,
  RunObservation,
  TaskVerdict,
  ToolCallObservation,
} from './types.js';
export { judgeTask, readPathsOf, runCommandsOf } from './judge.js';
export { summarizeRuns } from './report.js';
export type { L3Summary, L3TaskRecord, L3TaskSummary } from './report.js';
