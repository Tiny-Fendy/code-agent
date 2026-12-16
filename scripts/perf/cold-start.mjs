#!/usr/bin/env node
/**
 * 冷启动测量（基线 §9.1）
 *
 * 口径：进程启动 → 窗口首次 did-finish-load。主进程在 CODE_AGENT_PERF=1 时
 * 打点、输出 `PERF_COLD_START_MS=<ms>` 后退出（见 AppBootstrap.reportColdStart）。
 *
 * 用法：
 *   pnpm build:electron
 *   node scripts/perf/cold-start.mjs [--runs 3]
 *
 * 只做量级判断：偶发偏差大，取多次运行的中位数。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const pkgDir = path.join(root, 'packages/electron-main');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--runs') args.runs = Number(argv[i + 1]);
  }
  return args;
}

if (!existsSync(path.join(pkgDir, 'dist/main/index.js'))) {
  console.error('缺少 Electron 构建产物，请先运行 pnpm build:electron');
  process.exit(1);
}

/** 启动一次应用，等待打点行后退出 */
function launchOnce(timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['exec', 'electron', '.'], {
      cwd: pkgDir,
      env: { ...process.env, CODE_AGENT_PERF: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`冷启动等待超时（${timeoutMs}ms）\n${output.slice(-800)}`));
    }, timeoutMs);

    const onData = (chunk) => {
      output += chunk.toString();
      const match = output.match(/PERF_COLD_START_MS=([\d.]+)/);
      if (!match) return;
      clearTimeout(timer);
      child.kill();
      resolve(Number(match[1]));
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const { runs = 3 } = parseArgs(process.argv.slice(2));
const samples = [];
for (let i = 0; i < runs; i += 1) {
  const ms = await launchOnce();
  samples.push(ms);
  console.log(`第 ${i + 1} 次：${ms.toFixed(1)}ms`);
}

samples.sort((a, b) => a - b);
const median = samples[Math.floor(samples.length / 2)];
console.log(
  `\n冷启动中位数 ${median.toFixed(1)}ms（${samples.map((s) => s.toFixed(0)).join(' / ')}）` +
    `｜基线 < 2000ms → ${median < 2000 ? 'PASS' : 'FAIL'}`,
);
