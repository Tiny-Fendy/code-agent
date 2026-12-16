#!/usr/bin/env node
/**
 * 长会话堆内存稳定性测量（基线 §9.1）
 *
 * 口径：同一 Agent 连续 200 轮假对话（MockProvider，不经 LLM），
 * 每 10 轮强制 GC 后采样 heapUsed，观察是否持续上升。
 *
 * 判据是「是否持续上升」而不是绝对值：会话历史本身会占用内存，
 * 因此同时看前 1/4 与后 1/4 的均值差、以及整体线性斜率。
 *
 * 用法：
 *   pnpm build:agent
 *   node scripts/perf/heap.mjs [--rounds 200]
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);

// 需要 GC 才能量到真实占用：没有 --expose-gc 时用子进程重跑自己
if (typeof global.gc !== 'function') {
  const result = spawnSync(process.execPath, ['--expose-gc', self, ...process.argv.slice(2)], {
    stdio: 'inherit',
  });
  process.exit(result.status ?? 1);
}

const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const { Agent, MockProvider, setMockProvider } = await import(
  path.join(root, 'packages/agent-core/dist/index.js')
);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--rounds') args.rounds = Number(argv[i + 1]);
  }
  return args;
}

const { rounds = 200 } = parseArgs(process.argv.slice(2));

setMockProvider(
  new MockProvider([{ role: 'assistant', content: '收到' }], { onExhausted: 'loop' }),
);

const agent = new Agent(
  { apiKey: 'perf', baseUrl: 'http://perf.local', model: 'perf-model', maxSteps: 2 },
  root,
);

const samples = [];
for (let round = 1; round <= rounds; round += 1) {
  for await (const _ of agent.run(`第 ${round} 轮`)) {
    // 只关心内存曲线，事件内容忽略
  }
  if (round % 10 === 0) {
    global.gc();
    samples.push({ round, mb: process.memoryUsage().heapUsed / 1024 / 1024 });
  }
}

/** 最小二乘斜率（MB / 100 轮） */
function slopePer100(points) {
  const n = points.length;
  const meanX = points.reduce((sum, p) => sum + p.round, 0) / n;
  const meanY = points.reduce((sum, p) => sum + p.mb, 0) / n;
  let num = 0;
  let den = 0;
  for (const point of points) {
    num += (point.round - meanX) * (point.mb - meanY);
    den += (point.round - meanX) ** 2;
  }
  return (num / den) * 100;
}

const quarter = Math.max(1, Math.floor(samples.length / 4));
const head = samples.slice(0, quarter);
const tail = samples.slice(-quarter);
const mean = (list) => list.reduce((sum, p) => sum + p.mb, 0) / list.length;
const headMean = mean(head);
const tailMean = mean(tail);
const slope = slopePer100(samples);
const first = samples[0];
const last = samples[samples.length - 1];

console.log(`轮数 ${rounds}｜采样 ${samples.length} 次（每 10 轮 GC 后）`);
console.log(`首样 ${first.mb.toFixed(2)}MB → 末样 ${last.mb.toFixed(2)}MB`);
console.log(`前 1/4 均值 ${headMean.toFixed(2)}MB｜后 1/4 均值 ${tailMean.toFixed(2)}MB｜差 ${(tailMean - headMean).toFixed(2)}MB`);
console.log(`线性斜率 ${slope.toFixed(2)}MB / 100 轮`);
console.log(
  `判读：${slope > 5 ? '存在明显上升趋势，需排查泄漏' : '未见明显单调增长（历史本身占用的正常增量）'}`,
);
