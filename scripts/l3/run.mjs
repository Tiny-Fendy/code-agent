#!/usr/bin/env node
/**
 * L3 golden task 运行器
 *
 * 用法：
 *   1) 准备固定 commit 的工作区（含依赖）：
 *        node scripts/l3/prepare.mjs
 *   2) 自检：用参考补丁验证「目标测试 + 基线」这套判定本身是通的（不需要 API key）：
 *        node scripts/l3/run.mjs --workspace .l3/workspace --self-check
 *   3) 真实评测（需要真实模型）：
 *        CODE_AGENT_API_KEY=sk-xxx node scripts/l3/run.mjs --workspace .l3/workspace
 *
 * 判定只有两条客观命令：目标测试通过 + 基线全量不回归；
 * 轨迹断言只看「读过相关文件」「执行过验证命令」，模型自述不计分。
 *
 * 注意：评测是无人值守的，工具确认一律放行；隔离靠一次性 worktree，
 * 每次任务结束都会 git checkout + git clean 还原。
 */

import { execFile } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const tasksDir = path.join(root, 'scripts/l3/tasks');
const reportsDir = path.join(root, 'scripts/l3/reports');
const COMMAND_TIMEOUT_MS = 15 * 60 * 1000;

/** 解析 --key value 形式参数 */
function parseArgs(argv) {
  const args = { flags: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      args.flags.add(key);
    } else {
      args[key] = value;
      i += 1;
    }
  }
  return args;
}

async function git(args, cwd) {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

/** 跑一条判定命令，失败也返回结果（不抛） */
async function runCommand(command, cwd) {
  try {
    const { stdout, stderr } = await exec('sh', ['-c', command], {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      timeout: COMMAND_TIMEOUT_MS,
    });
    return { exitCode: 0, output: `${stdout}\n${stderr}`.trim() };
  } catch (err) {
    const stdout = err.stdout ?? '';
    const stderr = err.stderr ?? err.message ?? '';
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      output: `${stdout}\n${stderr}`.trim(),
    };
  }
}

async function loadTasks(ids) {
  const entries = await readdir(tasksDir, { withFileTypes: true });
  const tasks = [];
  for (const entry of entries.filter(item => item.isDirectory())) {
    const dir = path.join(tasksDir, entry.name);
    const task = JSON.parse(await readFile(path.join(dir, 'task.json'), 'utf8'));
    if (ids && !ids.includes(task.id)) continue;
    tasks.push({ ...task, dir });
  }
  if (ids) {
    const missing = ids.filter(id => !tasks.some(task => task.id === id));
    if (missing.length > 0) throw new Error(`未知任务：${missing.join('、')}`);
  }
  return tasks.sort((a, b) => a.id.localeCompare(b.id));
}

/** 注入目标测试（模型看不到它，判定期才出现） */
async function injectTargetTest(task, workspace) {
  const dest = path.join(workspace, task.targetTest.path);
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(path.join(task.dir, 'target.test.ts.txt'), dest);
}

/** 还原工作区：丢弃模型改动与注入文件（node_modules 被 gitignore，不受影响） */
async function resetWorkspace(workspace) {
  await git(['checkout', '--', '.'], workspace);
  await git(['clean', '-fd'], workspace);
}

/** 自检：参考补丁 + 目标测试 + 基线，验证判定链路本身可用 */
async function selfCheckTask(task, workspace) {
  await git(['apply', path.join(task.dir, 'reference.patch')], workspace);
  await injectTargetTest(task, workspace);

  const target = await runCommand(task.targetTest.command, workspace);
  const baseline =
    target.exitCode === 0
      ? await runCommand(task.baselineCommand, workspace)
      : { exitCode: -1, output: '目标测试未通过，跳过基线' };

  await resetWorkspace(workspace);
  return {
    taskId: task.id,
    target,
    baseline,
    passed: target.exitCode === 0 && baseline.exitCode === 0,
  };
}

/** 真实模型评测：跑一轮任务，返回观测 */
async function runWithAgent(task, workspace) {
  const { Agent } = await import(path.join(root, 'packages/agent-core/dist/index.js'));

  const config = {
    apiKey: process.env.CODE_AGENT_API_KEY,
    baseUrl: process.env.CODE_AGENT_BASE_URL ?? 'https://api.deepseek.com/v1',
    model: process.env.CODE_AGENT_MODEL ?? 'deepseek-chat',
    temperature: 0,
    maxSteps: Number(process.env.L3_MAX_STEPS ?? '20'),
  };

  const agent = new Agent(config, workspace, {
    // 无人值守评测：确认一律放行，隔离由一次性工作区承担
    onConfirm: async () => true,
  });

  const toolCalls = [];
  let steps = 0;
  const started = Date.now();

  const generator = agent.run(task.prompt);
  let result;
  while (true) {
    const { value, done } = await generator.next();
    if (done) {
      result = value;
      break;
    }
    if (value.type === 'tool_call_start') {
      toolCalls.push({ name: value.data.toolName, args: value.data.arguments });
    }
    if (typeof value.data?.step === 'number') steps = Math.max(steps, value.data.step);
  }

  const status = result?.status ?? 'unknown';
  const finished = status === 'finished' || status === 'completed';
  const error =
    status === 'llmFailed'
      ? (result.message ?? 'llmFailed')
      : status === 'maxSteps'
        ? '达到最大步数'
        : status === 'aborted'
          ? '被中断'
          : undefined;

  return {
    finished,
    status,
    steps,
    // provider 流未解析 usage：token 指标暂无可信数据源（见 change.md §5）
    tokenUsage: null,
    durationMs: Date.now() - started,
    toolCalls,
    error,
  };
}

/** 真实评测：模型跑完后注入目标测试，再跑基线与判定 */
async function judgeTaskWithAgent(task, workspace) {
  const observation = await runWithAgent(task, workspace);
  await injectTargetTest(task, workspace);

  const target = await runCommand(task.targetTest.command, workspace);
  const baseline =
    target.exitCode === 0
      ? await runCommand(task.baselineCommand, workspace)
      : { exitCode: -1, output: '目标测试未通过，跳过基线' };

  await resetWorkspace(workspace);
  return { observation, target, baseline };
}

function statusOf(outcome) {
  if (outcome.exitCode === 0) return 'PASS';
  if (outcome.exitCode === -1) return 'SKIP';
  return 'FAIL';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workspace = path.resolve(root, args.workspace ?? '.l3/workspace');
  const ids = typeof args.tasks === 'string' ? args.tasks.split(',').map(id => id.trim()) : null;
  const selfCheck = args.flags.has('self-check');

  if (!existsSync(workspace)) {
    throw new Error(`工作区不存在：${workspace}；先运行 node scripts/l3/prepare.mjs`);
  }
  if (!selfCheck && !process.env.CODE_AGENT_API_KEY) {
    throw new Error('真实评测需要 CODE_AGENT_API_KEY；只想验证判定链路可用 --self-check');
  }
  if (!existsSync(path.join(root, 'packages/agent-core/dist/evaluation/index.js'))) {
    throw new Error('缺少 agent-core 构建产物，请先运行 pnpm build:agent');
  }

  const tasks = await loadTasks(ids);
  const head = await git(['rev-parse', '--short', 'HEAD'], workspace);
  const dirty = await git(['status', '--porcelain'], workspace);
  if (dirty.length > 0) {
    throw new Error(`工作区不干净，先还原：\n${dirty}`);
  }

  const judgeModule = selfCheck
    ? null
    : await import(path.join(root, 'packages/agent-core/dist/evaluation/index.js'));

  const records = [];
  const results = [];

  for (const task of tasks) {
    if (!head.startsWith(task.commit)) {
      throw new Error(`工作区 HEAD 为 ${head}，任务 ${task.id} 要求 ${task.commit}`);
    }
    console.log(`\n▶ ${task.id}：${task.title}`);

    if (selfCheck) {
      const result = await selfCheckTask(task, workspace);
      results.push(result);
      console.log(
        `  目标测试 ${statusOf(result.target)} / 基线 ${statusOf(result.baseline)} → ${result.passed ? 'PASS' : 'FAIL'}`,
      );
      if (!result.passed) {
        console.log(`  目标输出尾部：\n${result.target.output.slice(-800)}`);
        console.log(`  基线输出尾部：\n${result.baseline.output.slice(-800)}`);
      }
      continue;
    }

    const { observation, target, baseline } = await judgeTaskWithAgent(task, workspace);
    const verdict = judgeModule.judgeTask({ task, observation, targetTest: target, baseline });
    records.push({ taskId: task.id, verdict, observation });
    results.push({ taskId: task.id, verdict, observation, target, baseline });
    console.log(
      `  ${verdict.passed ? 'PASS' : 'FAIL'}｜${observation.steps} 步｜${(observation.durationMs / 1000).toFixed(1)}s` +
        `｜目标 ${statusOf(target)}｜基线 ${statusOf(baseline)}`,
    );
    for (const check of verdict.checks.filter(item => !item.ok)) {
      console.log(`  ✗ ${check.label}：${check.detail}`);
    }
  }

  const generatedAt = new Date().toISOString();
  const report = {
    mode: selfCheck ? 'self-check' : 'l3',
    generatedAt,
    workspace,
    head,
    results,
  };

  if (!selfCheck) {
    report.summary = judgeModule.summarizeRuns(records);
    const s = report.summary;
    console.log(
      `\n解决率 ${(s.solveRate * 100).toFixed(1)}%（${s.passed}/${s.total}）｜平均 ${s.avgSteps.toFixed(1)} 步` +
        `｜平均 ${(s.avgDurationMs / 1000).toFixed(1)}s｜token ${s.avgTokens === null ? '无数据' : s.avgTokens.toFixed(0)}`,
    );
  }

  await mkdir(reportsDir, { recursive: true });
  const outPath = path.join(reportsDir, `${selfCheck ? 'self-check' : 'l3'}-${generatedAt.replace(/[:.]/g, '-')}.json`);
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`报告：${path.relative(root, outPath)}`);

  if (selfCheck && results.some(result => !result.passed)) process.exitCode = 1;
  if (!selfCheck && report.summary.passed < report.summary.total) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
