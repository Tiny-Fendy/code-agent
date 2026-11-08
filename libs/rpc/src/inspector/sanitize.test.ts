/**
 * 上报事件校验单测（D19）
 *
 * 覆盖：必填字段非法整条丢弃、可选字段非法仅忽略、未声明字段不透传。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeTraceEvent } from './core/sanitize.js';

/** 合法基础事件：各用例按需覆盖字段 */
function raw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    traceId: 't1',
    side: 'renderer',
    phase: 'request',
    service: 'chat',
    method: 'send',
    timestamp: 1000,
    payload: [],
    ...overrides,
  };
}

test('非对象输入直接丢弃', () => {
  assert.equal(sanitizeTraceEvent(null), null);
  assert.equal(sanitizeTraceEvent(undefined), null);
  assert.equal(sanitizeTraceEvent('event'), null);
  assert.equal(sanitizeTraceEvent(42), null);
});

test('必填字段非法则整条丢弃', () => {
  assert.equal(sanitizeTraceEvent(raw({ traceId: 1 })), null);
  assert.equal(sanitizeTraceEvent(raw({ service: null })), null);
  assert.equal(sanitizeTraceEvent(raw({ method: ['send'] })), null);
  assert.equal(sanitizeTraceEvent(raw({ side: 'unknown' })), null);
  assert.equal(sanitizeTraceEvent(raw({ timestamp: '1000' })), null);
  assert.equal(sanitizeTraceEvent(raw({ timestamp: Number.NaN })), null);
  assert.equal(sanitizeTraceEvent(raw({ phase: 'invoke' })), null);
});

test('request：保留 payload，未声明字段不透传', () => {
  const event = sanitizeTraceEvent(raw({ evil: 'x', payload: { text: 'hi' } }));
  assert.ok(event);
  assert.equal(event.phase, 'request');
  assert.deepEqual(Object.keys(event).sort(), [
    'method',
    'payload',
    'phase',
    'service',
    'side',
    'timestamp',
    'traceId',
  ]);
  assert.deepEqual(event.payload, { text: 'hi' });
});

test('response：ok 必须是布尔，错误对象缺字段则整块忽略', () => {
  assert.equal(sanitizeTraceEvent(raw({ phase: 'response' })), null);
  assert.equal(sanitizeTraceEvent(raw({ phase: 'response', ok: 'true' })), null);

  const event = sanitizeTraceEvent(
    raw({
      phase: 'response',
      ok: false,
      duration: 12.5,
      streamId: 's1',
      error: { code: 'E', message: 'boom' },
      payload: 'oops',
    }),
  );
  assert.ok(event);
  assert.equal(event.phase, 'response');
  assert.equal(event.ok, false);
  assert.equal(event.duration, 12.5);
  assert.equal(event.streamId, 's1');
  assert.deepEqual(event.error, { code: 'E', message: 'boom' });
  assert.equal(event.payload, 'oops');

  const partial = sanitizeTraceEvent(
    raw({ phase: 'response', ok: true, error: { code: 'E' }, duration: 'slow' }),
  );
  assert.ok(partial);
  assert.equal(partial.phase, 'response');
  assert.equal(partial.error, undefined);
  assert.equal(partial.duration, undefined);
});

test('stream-next：缺 streamId 丢弃，payload 原样保留', () => {
  assert.equal(sanitizeTraceEvent(raw({ phase: 'stream-next' })), null);

  const event = sanitizeTraceEvent(raw({ phase: 'stream-next', streamId: 's1', payload: 'chunk' }));
  assert.ok(event);
  assert.equal(event.phase, 'stream-next');
  assert.equal(event.streamId, 's1');
  assert.equal(event.payload, 'chunk');
});

test('stream-end：endStatus 白名单，ok 按终局推导', () => {
  assert.equal(
    sanitizeTraceEvent(raw({ phase: 'stream-end', streamId: 's1', endStatus: '<img onerror=1>' })),
    null,
  );

  const failed = sanitizeTraceEvent(
    raw({ phase: 'stream-end', streamId: 's1', endStatus: 'failed', error: { code: 'E', message: 'm' } }),
  );
  assert.ok(failed);
  assert.equal(failed.phase, 'stream-end');
  assert.equal(failed.endStatus, 'failed');
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.error, { code: 'E', message: 'm' });

  const completed = sanitizeTraceEvent(
    raw({ phase: 'stream-end', streamId: 's1', endStatus: 'completed', ok: false, error: { code: 'E', message: 'm' } }),
  );
  assert.ok(completed);
  assert.equal(completed.phase, 'stream-end');
  assert.equal(completed.ok, true);
  assert.equal(completed.error, undefined);
});

test('webContentsId 仅数字保留（main 接收处仍会覆盖为 sender.id）', () => {
  const event = sanitizeTraceEvent(raw({ webContentsId: 7 }));
  assert.ok(event);
  assert.equal(event.webContentsId, 7);

  const dropped = sanitizeTraceEvent(raw({ webContentsId: '7' }));
  assert.ok(dropped);
  assert.equal(dropped.webContentsId, undefined);
});
