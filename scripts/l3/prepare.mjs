#!/usr/bin/env node
/**
 * L3 工作区准备：在固定 commit 上建一次性 worktree 并安装依赖
 *
 * 用法：
 *   node scripts/l3/prepare.mjs [--dir .l3/workspace] [--force]
 *
 * 说明：
 * - 工作区放在仓库内（.l3/，已 gitignore）而不是系统临时目录，
 *   这样 git worktree 的注册信息与仓库一致，清理只需 `git worktree remove`。
 * - 依赖用离线安装（pnpm store 已有缓存）；没有缓存时会提示改为联网安装。
 * - 评测结束由 run.mjs 逐任务还原文件；整块回收用 `git worktree remove .l3/workspace`。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const tasksDir = path.join(root, 'scripts/l3/tasks');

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

async function git(args, cwd = root) {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

/** 任务集必须共享同一个基线 commit，否则无法用单一工作区评测 */
async function resolveCommit() {
  const entries = await readdir(tasksDir, { withFileTypes: true });
  const commits = new Set();
  for (const entry of entries.filter(item => item.isDirectory())) {
    const task = JSON.parse(await readFile(path.join(tasksDir, entry.name, 'task.json'), 'utf8'));
    commits.add(task.commit);
  }
  if (commits.size !== 1) {
    throw new Error(`任务集的 commit 不一致：${[...commits].join('、')}`);
  }
  return [...commits][0];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = path.resolve(root, args.dir ?? '.l3/workspace');
  const force = args.flags.has('force');
  const commit = await resolveCommit();

  if (existsSync(dir)) {
    if (!force) {
      const head = await git(['rev-parse', '--short', 'HEAD'], dir);
      console.log(`工作区已存在：${path.relative(root, dir)}（HEAD ${head}）`);
      console.log('重新准备请加 --force（会先移除旧工作区）。');
      return;
    }
    console.log(`移除旧工作区：${path.relative(root, dir)}`);
    await git(['worktree', 'remove', '--force', dir]);
  }

  console.log(`创建 worktree：${path.relative(root, dir)} @ ${commit}`);
  await git(['worktree', 'add', '--detach', dir, commit]);

  // lockfile 未入库（.gitignore），所以不能 --frozen-lockfile；
  // 先离线（pnpm store 有缓存时最快），失败退联网安装
  console.log('安装依赖…');
  const install = async (extraArgs) => {
    await exec('pnpm', ['install', ...extraArgs], {
      cwd: dir,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
    });
  };
  try {
    await install(['--offline']);
    console.log('离线安装完成');
  } catch {
    console.log('离线安装不可用，改为联网安装…');
    try {
      await install([]);
    } catch (err) {
      console.error('依赖安装失败：');
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  // 目标测试会 import 包间产物（如 fetch-sse-client 的 dist），先构建一次
  console.log('构建各包…');
  try {
    await exec('pnpm', ['build:packages'], {
      cwd: dir,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
    });
  } catch (err) {
    console.error('构建失败：');
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  console.log('就绪。下一步：');
  console.log(`  node scripts/l3/run.mjs --workspace ${path.relative(root, dir)} --self-check`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
