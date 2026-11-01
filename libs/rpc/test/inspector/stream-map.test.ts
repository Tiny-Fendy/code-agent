/**
 * StreamTraceMap 单元测试（Task 2）
 *
 * 覆盖：写入回填 / 删除清理 / FIFO 淘汰 / 覆盖已有键不淘汰
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StreamTraceMap, type StreamTraceInfo } from '../../src/inspector/core/stream-map';

const info = (traceId: string): StreamTraceInfo => ({
  traceId,
  service: 'chat',
  method: 'send',
});

test('写入后按 streamId 回填 traceId / service / method', () => {
  const map = new StreamTraceMap();
  map.set('s1', info('t1'));

  assert.deepEqual(map.get('s1'), info('t1'));
  assert.equal(map.get('missing'), undefined);
});

test('delete 清理由 stream-end 触发的映射', () => {
  const map = new StreamTraceMap();
  map.set('s1', info('t1'));
  map.set('s2', info('t2'));

  map.delete('s1');
  assert.equal(map.get('s1'), undefined);
  assert.deepEqual(map.get('s2'), info('t2'));
  assert.equal(map.size, 1);
});

test('超出容量 FIFO 淘汰最旧映射', () => {
  const map = new StreamTraceMap(2);
  map.set('s1', info('t1'));
  map.set('s2', info('t2'));
  map.set('s3', info('t3'));

  assert.equal(map.get('s1'), undefined);
  assert.equal(map.get('s2')?.traceId, 't2');
  assert.equal(map.get('s3')?.traceId, 't3');
  assert.equal(map.size, 2);
});

test('覆盖已有 streamId 不触发淘汰（Map 保持插入序）', () => {
  const map = new StreamTraceMap(2);
  map.set('s1', info('t1'));
  map.set('s2', info('t2'));
  map.set('s1', info('t1b'));

  assert.equal(map.size, 2);
  assert.equal(map.get('s1')?.traceId, 't1b');
  assert.equal(map.get('s2')?.traceId, 't2');
});
