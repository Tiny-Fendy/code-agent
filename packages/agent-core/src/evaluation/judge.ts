/**
 * L3 判定：把一次运行压成「通过 / 失败 + 逐项证据」
 *
 * 判定标准固定为两条客观命令（目标测试、基线全量），外加两条轨迹事实
 * （读过相关文件、跑过验证）。任何一条不满足即整体不通过；
 * 模型自述、文本输出质量一律不计分（蓝图 §4.9：判定必须客观可执行）。
 */

import type {
  CommandOutcome,
  GoldenTask,
  JudgeCheck,
  JudgeInput,
  RunObservation,
  TaskVerdict,
  ToolCallObservation,
} from './types.js';

/** 失败输出只保留尾部：报错通常在最后几行 */
const OUTPUT_TAIL_CHARS = 600;

function tail(output: string): string {
  const text = output.trim();
  if (text.length <= OUTPUT_TAIL_CHARS) return text;
  return `…${text.slice(text.length - OUTPUT_TAIL_CHARS)}`;
}

/** 观测中读过文件的路径（read_file 的 path 参数） */
export function readPathsOf(observation: RunObservation): string[] {
  return observation.toolCalls
    .filter((call: ToolCallObservation) => call.name === 'read_file')
    .map(call => (typeof call.args.path === 'string' ? call.args.path : ''))
    .filter((path): path is string => path.length > 0);
}

/** 观测中执行过的 shell 命令 */
export function runCommandsOf(observation: RunObservation): string[] {
  return observation.toolCalls
    .filter(call => call.name === 'run_command')
    .map(call => (typeof call.args.command === 'string' ? call.args.command : ''))
    .filter((command): command is string => command.length > 0);
}

function commandCheck(id: string, label: string, outcome: CommandOutcome): JudgeCheck {
  return {
    id,
    label,
    ok: outcome.exitCode === 0,
    detail: outcome.exitCode === 0 ? 'exit=0' : `exit=${outcome.exitCode}：${tail(outcome.output)}`,
  };
}

/**
 * 判定一次运行
 *
 * 检查项 id 稳定，便于报告按 id 聚合失败原因。
 */
export function judgeTask(input: JudgeInput): TaskVerdict {
  const { task, observation, targetTest, baseline } = input;
  const checks: JudgeCheck[] = [];

  checks.push({
    id: 'agent-finished',
    label: '模型主动收尾',
    ok: observation.finished && !observation.error,
    detail: observation.error
      ? `${observation.status}：${observation.error}`
      : `${observation.status}，${observation.steps} 步`,
  });

  checks.push(commandCheck('target-test', '目标测试通过', targetTest));
  checks.push(commandCheck('no-regression', '原测试不回归', baseline));

  const readPaths = readPathsOf(observation);
  for (const fragment of task.trace.mustRead) {
    checks.push({
      id: `trace-read:${fragment}`,
      label: `读过 ${fragment}`,
      ok: readPaths.some(path => path.includes(fragment)),
      detail: readPaths.length > 0 ? `已读：${readPaths.join('、')}` : '没有任何 read_file 调用',
    });
  }

  const commands = runCommandsOf(observation);
  for (const fragment of task.trace.mustRun) {
    checks.push({
      id: `trace-run:${fragment}`,
      label: `执行过 ${fragment}`,
      ok: commands.some(command => command.includes(fragment)),
      detail: commands.length > 0 ? `已执行：${commands.join('；')}` : '没有 run_command 调用',
    });
  }

  return {
    taskId: task.id,
    passed: checks.every(check => check.ok),
    checks,
  };
}
