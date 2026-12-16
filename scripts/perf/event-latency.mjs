#!/usr/bin/env node
/**
 * 事件转发延迟测量（基线 §9.1）
 *
 * 口径：主进程 RPC 帧发出（Router emitter.send）→ 渲染端 Transport 回调收到，
 * 进程内 loopback，不经 Electron IPC、不含 React 渲染。
 * 指标是「转发链路自身」的开销；UI 侧真实时延用 Inspector 两侧时间戳人工读数
 * （见 libs/rpc 的 inspector），两者一起看。
 *
 * 用法：
 *   pnpm build:packages
 *   node scripts/perf/event-latency.mjs [--frames 500]
 *
 * 基线 < 50ms；这里输出中位数、p95 与最大值。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

// 直接从 Router 模块导入：main/index 会连带 inspector（依赖 electron），纯 Node 下不可用
const { RpcRouter, createRpcStream } = await import(path.join(root, 'libs/rpc/dist/main/Router.js'));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--frames') args.frames = Number(argv[i + 1]);
  }
  return args;
}

const { frames = 500 } = parseArgs(process.argv.slice(2));

const listeners = new Set();
const sentAt = new WeakMap();
const latencies = [];

const emitter = {
  send(frame) {
    sentAt.set(frame, performance.now());
    for (const listener of [...listeners]) listener(frame);
  },
};

const transport = {
  invoke(service, method, args) {
    return router.dispatch(service, method, args, emitter);
  },
  onStream(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
};

transport.onStream((frame) => {
  const at = sentAt.get(frame);
  if (at !== undefined) latencies.push(performance.now() - at);
});

const router = new RpcRouter({ serviceKeys: ['perf'] });
router.registerService('perf', {
  stream() {
    return createRpcStream(
      (async function* () {
        for (let i = 0; i < frames; i += 1) {
          yield { type: 'tick', index: i };
        }
        return { status: 'completed' };
      })(),
    );
  },
});

const deadline = Date.now() + 10000;
void transport.invoke('perf', 'stream', undefined);
while (latencies.length < frames && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

if (latencies.length < frames) {
  console.error(`只收到 ${latencies.length}/${frames} 帧，测量未完成`);
  process.exit(1);
}

const sorted = [...latencies].sort((a, b) => a - b);
const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
const median = pick(0.5);
const p95 = pick(0.95);
const max = sorted[sorted.length - 1];

console.log(
  `帧数 ${frames}｜中位数 ${median.toFixed(3)}ms｜p95 ${p95.toFixed(3)}ms｜最大 ${max.toFixed(3)}ms` +
    `｜基线 < 50ms → ${p95 < 50 ? 'PASS' : 'FAIL'}`,
);
