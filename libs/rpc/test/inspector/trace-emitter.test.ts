/**
 * createTraceEmitter / toFrameEvent 单元测试（Task 4 / D3.2）
 *
 * 覆盖：流帧事件形状（next / end 三态）、先 record 再 send、销毁后只 record 不投递。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RPC, type StreamFrame } from '../../src/protocol';
import { createTraceEmitter, toFrameEvent } from '../../src/inspector/trace-emitter';
import type { RpcTraceEvent } from '../../src/inspector/types';

const target = { traceId: 't1', service: 'chat', method: 'send' };

const nextFrame: StreamFrame = { streamId: 's1', kind: 'next', value: { type: 'delta', data: 'a' } };

function makeSenderStub(id = 3) {
  const order: string[] = [];
  let destroyed = false;
  return {
    id,
    order,
    destroy: () => {
      destroyed = true;
    },
    isDestroyed: () => destroyed,
    send(channel: string, frame: unknown) {
      order.push(`send:${channel}`);
      void frame;
    },
  };
}

test('toFrameEvent：next 帧带 payload 与 streamId', () => {
  const event = toFrameEvent(nextFrame, target, 3);
  assert.equal(event.traceId, 't1');
  assert.equal(event.streamId, 's1');
  assert.equal(event.side, 'main');
  assert.equal(event.phase, 'stream-next');
  assert.equal(event.service, 'chat');
  assert.equal(event.method, 'send');
  assert.equal(event.webContentsId, 3);
  assert.deepEqual(event.payload, { type: 'delta', data: 'a' });
});

test('toFrameEvent：end 帧三态', () => {
  const completed = toFrameEvent(
    { streamId: 's1', kind: 'end', value: { status: 'completed' } },
    target,
    3,
  );
  assert.equal(completed.phase, 'stream-end');
  assert.equal(completed.endStatus, 'completed');
  assert.equal(completed.ok, true);

  const aborted = toFrameEvent(
    { streamId: 's1', kind: 'end', value: { status: 'aborted' } },
    target,
    3,
  );
  assert.equal(aborted.endStatus, 'aborted');
  assert.equal(aborted.ok, false);
  assert.equal('error' in aborted, false);

  const failed = toFrameEvent(
    { streamId: 's1', kind: 'end', value: { status: 'failed', error: { code: 'X', message: 'bad' } } },
    target,
    3,
  );
  assert.equal(failed.endStatus, 'failed');
  assert.deepEqual(failed.error, { code: 'X', message: 'bad' });
});

test('createTraceEmitter 先 record 再 send', () => {
  const sender = makeSenderStub();
  const order: string[] = [];
  const events: RpcTraceEvent[] = [];
  const emitter = createTraceEmitter(
    (e) => {
      events.push(e);
      order.push('record');
    },
    sender,
    target,
  );

  emitter.send(nextFrame);

  assert.equal(events.length, 1);
  assert.deepEqual(order.concat(sender.order), ['record', `send:${RPC.STREAM}`]);
});

test('sender 销毁后仍 record，但不投递', () => {
  const sender = makeSenderStub();
  const events: RpcTraceEvent[] = [];
  const emitter = createTraceEmitter((e) => events.push(e), sender, target);

  sender.destroy();
  emitter.send({ streamId: 's1', kind: 'end', value: { status: 'aborted' } });

  assert.equal(events.length, 1);
  assert.equal(sender.order.length, 0);
});
