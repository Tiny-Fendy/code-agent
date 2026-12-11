/**
 * createDispatchHandler 单元测试（假 router / 假 inspector / 假 sender，不启动 Electron）
 *
 * 覆盖（Task 1 / Task 4，F2/F6/D2/D3.2/D12）：
 * - traceId 回带：请求携带 → 响应附加同一值；请求未携带 → 响应无 traceId 键
 * - dispatch 收到原始 service/method/args（traceId 不泄漏进 args）
 * - emitter 经 sender.send(RPC.STREAM) 投递；isDestroyed 后静默丢弃
 * - inspector 埋点：request / response 事件形状、duration、streamId；无 traceId 不埋点
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RPC, type RpcResponse } from '../../protocol.js';
import { createDispatchHandler } from '../dispatch-handler.js';
import type { StreamEmitter } from '../Router.js';
import type { DispatchInspector } from '../dispatch-handler.js';
import { createTraceEmitter } from '../../inspector/capture/emitter.js';
import type { RpcResponseEvent, RpcTraceEvent } from '../../inspector/core/types.js';

/** 假 router：记录 dispatch 入参并捕获 emitter */
function makeRouterStub(respond?: () => RpcResponse<unknown>) {
  const calls: Array<{ service: string; method: string; args: unknown[] }> = [];
  let emitter: StreamEmitter | undefined;
  return {
    calls,
    getEmitter: () => emitter,
    async dispatch(
      service: string,
      method: string,
      args: unknown[],
      em: StreamEmitter,
    ): Promise<RpcResponse<unknown>> {
      calls.push({ service, method, args });
      emitter = em;
      return respond?.() ?? { ok: true, data: null };
    },
  };
}

/** 假 sender：记录 send 帧，可切换销毁态 */
function makeSenderStub(id = 7) {
  const frames: Array<{ channel: string; frame: unknown }> = [];
  // 记录 record → send 的先后（main 埋点要求先 record 再投递）
  const sequence: string[] = [];
  let destroyed = false;
  return {
    id,
    frames,
    sequence,
    destroy: () => {
      destroyed = true;
    },
    isDestroyed: () => destroyed,
    send(channel: string, frame: unknown) {
      sequence.push('send');
      frames.push({ channel, frame });
    },
  };
}

test('请求携带 traceId 时响应原样回带', async () => {
  const router = makeRouterStub(() => ({ ok: true, data: 42 }));
  const handler = createDispatchHandler(router);

  const res = await handler(
    { sender: makeSenderStub() },
    { service: 'config', method: 'get', args: ['theme'], traceId: 't-123' },
  );

  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.data, 42);
  assert.equal((res as Record<string, unknown>).traceId, 't-123');
});

test('请求未携带 traceId 时响应不含 traceId 键', async () => {
  const router = makeRouterStub(() => ({ ok: false, error: { code: 'X', message: 'm' } }));
  const handler = createDispatchHandler(router);

  const res = await handler({ sender: makeSenderStub() }, {
    service: 'a',
    method: 'b',
    args: [],
  });

  assert.equal(res.ok, false);
  assert.equal('traceId' in (res as object), false);
});

test('dispatch 收到原始 service/method/args（traceId 不进 args）', async () => {
  const router = makeRouterStub();
  const handler = createDispatchHandler(router);

  await handler(
    { sender: makeSenderStub() },
    { service: 'chat', method: 'send', args: ['hi', { stream: true }], traceId: 't-9' },
  );

  assert.deepEqual(router.calls, [
    { service: 'chat', method: 'send', args: ['hi', { stream: true }] },
  ]);
});

test('emitter 经 RPC.STREAM 投递；sender 销毁后静默丢弃', async () => {
  const router = makeRouterStub();
  const sender = makeSenderStub();
  const handler = createDispatchHandler(router);

  await handler({ sender }, { service: 's', method: 'm', args: [] });

  const emitter = router.getEmitter()!;
  const frame = { streamId: 's1', kind: 'next', value: { type: 'e' } } as const;
  emitter.send(frame);
  assert.deepEqual(sender.frames, [{ channel: RPC.STREAM, frame }]);

  sender.destroy();
  emitter.send(frame);
  assert.equal(sender.frames.length, 1);
});

// ---- inspector 埋点 ----

/** 假 inspector：record 收集事件；wrapEmitter 用真实 trace-emitter 实现 */
function makeInspectorStub() {
  const events: RpcTraceEvent[] = [];
  const inspector: DispatchInspector = {
    record(event) {
      events.push(event);
    },
    wrapEmitter(sender, req) {
      return createTraceEmitter((event) => events.push(event), sender, req);
    },
  };
  return { events, inspector };
}

test('埋点：request / response 事件形状与 duration', async () => {
  const router = makeRouterStub(() => ({ ok: true, data: 1 }));
  const { events, inspector } = makeInspectorStub();
  const sender = makeSenderStub(11);
  const handler = createDispatchHandler(router, inspector);

  await handler(
    { sender },
    { service: 'config', method: 'get', args: ['theme'], traceId: 't-1' },
  );

  assert.equal(events.length, 2);
  const [request, response] = events;
  assert.equal(request!.phase, 'request');
  assert.equal(request!.side, 'main');
  assert.equal(request!.traceId, 't-1');
  assert.equal(request!.service, 'config');
  assert.equal(request!.method, 'get');
  assert.equal(request!.webContentsId, 11);
  assert.deepEqual(request!.payload, ['theme']);

  assert.equal(response!.phase, 'response');
  assert.equal(response!.ok, true);
  assert.equal(typeof response!.duration, 'number');
  assert.ok((response!.duration as number) >= 0);
  assert.equal('error' in response!, false);
});

test('埋点：失败响应带 error，流式响应带 streamId', async () => {
  const router = makeRouterStub(() => ({
    ok: false,
    error: { code: 'RPC_HANDLER_ERROR', message: 'boom' },
  }));
  const { events, inspector } = makeInspectorStub();
  const handler = createDispatchHandler(router, inspector);

  await handler({ sender: makeSenderStub() }, { service: 'a', method: 'b', args: [], traceId: 't-2' });
  const failedResponse = events[1] as RpcResponseEvent;
  assert.deepEqual(failedResponse.error, { code: 'RPC_HANDLER_ERROR', message: 'boom' });
  assert.equal(failedResponse.ok, false);

  const streamRouter = makeRouterStub(() => ({ ok: true, data: { __stream: 's1' } }));
  const second = makeInspectorStub();
  const streamHandler = createDispatchHandler(streamRouter, second.inspector);
  await streamHandler(
    { sender: makeSenderStub() },
    { service: 'chat', method: 'send', args: [], traceId: 't-3' },
  );
  assert.equal((second.events[1] as RpcResponseEvent).streamId, 's1');
});

test('埋点：请求未携带 traceId 时不产生任何事件', async () => {
  const router = makeRouterStub();
  const { events, inspector } = makeInspectorStub();
  const handler = createDispatchHandler(router, inspector);

  await handler({ sender: makeSenderStub() }, { service: 'a', method: 'b', args: [] });
  assert.equal(events.length, 0);
});

test('埋点：流帧经 handler 的 emitter 记录并投递', async () => {
  const router = makeRouterStub(() => ({ ok: true, data: { __stream: 's1' } }));
  const { events, inspector } = makeInspectorStub();
  const sender = makeSenderStub();
  const handler = createDispatchHandler(router, inspector);

  await handler(
    { sender },
    { service: 'chat', method: 'send', args: [], traceId: 't-4' },
  );

  router.getEmitter()!.send({
    streamId: 's1',
    kind: 'next',
    value: { type: 'delta', data: 'x' },
  });

  assert.equal(events.length, 3);
  const frameEvent = events[2]!;
  assert.equal(frameEvent.phase, 'stream-next');
  assert.equal(frameEvent.traceId, 't-4');
  assert.equal(frameEvent.streamId, 's1');
  assert.equal(sender.frames.length, 1);
});
