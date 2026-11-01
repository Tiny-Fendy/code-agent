/**
 * RpcTracer 单元测试（Task 2）
 *
 * 覆盖：环形溢出丢最旧 / subscribe 增量与退订 / clear / getEvents 快照
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RpcTracer } from '../../src/inspector/core/tracer';
import type { RpcTraceEvent } from '../../src/inspector/core/types';

function ev(traceId: string): RpcTraceEvent {
  return {
    traceId,
    side: 'main',
    phase: 'request',
    service: 'svc',
    method: 'm',
    payload: [],
    timestamp: 1,
  };
}

test('超出容量丢弃最旧事件，快照保持容量上限', () => {
  const tracer = new RpcTracer(3);
  for (const id of ['t1', 't2', 't3', 't4']) tracer.record(ev(id));

  assert.deepEqual(
    tracer.getEvents().map((e) => e.traceId),
    ['t2', 't3', 't4'],
  );
});

test('subscribe 收到增量事件，退订后不再收到', () => {
  const tracer = new RpcTracer();
  const seen: string[] = [];
  const off = tracer.subscribe((e) => seen.push(e.traceId));

  tracer.record(ev('t1'));
  tracer.record(ev('t2'));
  assert.deepEqual(seen, ['t1', 't2']);

  off();
  tracer.record(ev('t3'));
  assert.deepEqual(seen, ['t1', 't2']);
  // 退订只影响推送，不影响缓冲
  assert.equal(tracer.getEvents().length, 3);
});

test('多订阅者都收到同一事件', () => {
  const tracer = new RpcTracer();
  const a: string[] = [];
  const b: string[] = [];
  tracer.subscribe((e) => a.push(e.traceId));
  tracer.subscribe((e) => b.push(e.traceId));

  tracer.record(ev('t1'));
  assert.deepEqual(a, ['t1']);
  assert.deepEqual(b, ['t1']);
});

test('clear 清空缓冲但不移除订阅者', () => {
  const tracer = new RpcTracer();
  const seen: string[] = [];
  tracer.subscribe((e) => seen.push(e.traceId));

  tracer.record(ev('t1'));
  tracer.clear();
  assert.equal(tracer.getEvents().length, 0);

  tracer.record(ev('t2'));
  assert.deepEqual(seen, ['t1', 't2']);
  assert.deepEqual(
    tracer.getEvents().map((e) => e.traceId),
    ['t2'],
  );
});
