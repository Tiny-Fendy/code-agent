/**
 * createRpcTransport 单元测试（假 ipc 桩，不启动 Electron）
 *
 * 覆盖（Task 1，F1/F2/D12）：
 * - invoke 请求信封：单通道 + service/method/args + UUID 形状 traceId，逐次唯一
 * - 响应信封原样返回（main 回带的 traceId 对 client 透明）
 * - onStream 订阅转发帧、退订后不再收到
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RPC, type StreamFrame } from '../../src/protocol';
import { createRpcTransport, type IpcRendererLike } from '../../src/preload/transport';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Listener = (event: unknown, ...args: unknown[]) => void;

/** 假 ipc 桩：记录 invoke/send 载荷，可模拟 main 推流帧 */
function makeIpcStub(respond?: (req: unknown) => unknown) {
  const invokeCalls: Array<{ channel: string; payload: unknown }> = [];
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const listeners = new Map<string, Set<Listener>>();

  const stub: IpcRendererLike & {
    invokeCalls: typeof invokeCalls;
    sent: typeof sent;
    emitStream: (frame: StreamFrame) => void;
    listenerCount: (channel: string) => number;
  } = {
    invokeCalls,
    sent,
    async invoke(channel: string, payload: unknown) {
      invokeCalls.push({ channel, payload });
      return respond?.(payload);
    },
    on(channel: string, listener: Listener) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener(channel: string, listener: Listener) {
      listeners.get(channel)?.delete(listener);
    },
    send(channel: string, payload: unknown) {
      sent.push({ channel, payload });
    },
    emitStream(frame: StreamFrame) {
      for (const l of listeners.get(RPC.STREAM) ?? []) l({}, frame);
    },
    listenerCount(channel: string) {
      return listeners.get(channel)?.size ?? 0;
    },
  };
  return stub;
}

test('invoke 请求信封携带 UUID 形状 traceId，逐次唯一', async () => {
  const ipc = makeIpcStub(() => ({ ok: true, data: null }));
  const transport = createRpcTransport(ipc);

  await transport.invoke('config', 'get', ['theme']);
  await transport.invoke('config', 'get', ['lang']);

  assert.equal(ipc.invokeCalls.length, 2);
  const expectedArgs: unknown[][] = [['theme'], ['lang']];
  ipc.invokeCalls.forEach((call, i) => {
    assert.equal(call.channel, RPC.INVOKE);
    const req = call.payload as Record<string, unknown>;
    assert.equal(req.service, 'config');
    assert.equal(req.method, 'get');
    assert.deepEqual(req.args, expectedArgs[i]);
    assert.match(req.traceId as string, UUID_RE);
  });
  const [a, b] = ipc.invokeCalls.map((c) => (c.payload as { traceId: string }).traceId);
  assert.notEqual(a, b);
});

test('invoke 响应信封原样返回（含回带 traceId 对 client 透明）', async () => {
  const ipc = makeIpcStub((req) => ({
    ok: true,
    data: { theme: 'dark' },
    traceId: (req as { traceId: string }).traceId, // 模拟 main 回带
  }));
  const transport = createRpcTransport(ipc);

  const res = await transport.invoke('config', 'get', ['theme']);
  assert.equal(res.ok, true);
  if (res.ok) assert.deepEqual(res.data, { theme: 'dark' });
  // 回带的 traceId 与请求一致；类型上被 RpcResponse 吞掉，运行时存在
  const req = ipc.invokeCalls[0]!.payload as { traceId: string };
  assert.equal((res as Record<string, unknown>).traceId, req.traceId);
});

test('onStream 转发帧，退订后不再收到', () => {
  const ipc = makeIpcStub();
  const transport = createRpcTransport(ipc);

  const received: StreamFrame[] = [];
  const off = transport.onStream((frame) => received.push(frame));

  const frame: StreamFrame = {
    streamId: 's1',
    kind: 'next',
    value: { type: 'delta', data: 'a' },
  };
  ipc.emitStream(frame);
  assert.deepEqual(received, [frame]);
  // dev 下另有 inspector 的单一 tap 常驻（与 onStream 订阅无关，D3.1）
  assert.equal(ipc.listenerCount(RPC.STREAM), 2);

  off();
  assert.equal(ipc.listenerCount(RPC.STREAM), 1);
  ipc.emitStream(frame);
  assert.equal(received.length, 1);
});
