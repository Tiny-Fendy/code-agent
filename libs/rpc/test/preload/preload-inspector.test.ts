/**
 * createPreloadInspector / createRpcTransport 埋点单元测试（Task 3）
 *
 * 覆盖（F5 / F8 / D3.1）：
 * - invoke 产生 request + response 两条 upload 事件，duration / ok / error 形状正确
 * - 流式：`__stream` 响应建立映射后，tap 帧事件带正确 traceId；end 帧后映射清理
 * - 多个 onStream 订阅共存时每帧只 record 一次
 * - 重复 createPreloadInspector 不重复注册 tap
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RPC, type RpcResponse, type StreamFrame } from '../../src/protocol';
import { INSPECTOR_UPLOAD } from '../../src/inspector/core/channels';
import { createPreloadInspector } from '../../src/inspector/capture/renderer';
import { createRpcTransport, type IpcRendererLike } from '../../src/preload/transport';

type Listener = (event: unknown, ...args: unknown[]) => void;

function makeIpcStub(respond?: (req: unknown) => RpcResponse<unknown>) {
  const invokeCalls: unknown[] = [];
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const listeners = new Map<string, Set<Listener>>();
  let destroyed = false;

  const stub = {
    invokeCalls,
    sent,
    async invoke(_channel: string, req: unknown) {
      invokeCalls.push(req);
      return respond?.(req) ?? { ok: true, data: null };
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
      // 已销毁的窗口不再产生上报（模拟窗口关闭后的静默）
      if (destroyed) return;
      sent.push({ channel, payload });
    },
    emitStream(frame: StreamFrame) {
      for (const l of listeners.get(RPC.STREAM) ?? []) l({}, frame);
    },
    listenerCount(channel: string) {
      return listeners.get(channel)?.size ?? 0;
    },
    uploads() {
      return sent
        .filter((s) => s.channel === INSPECTOR_UPLOAD)
        .map((s) => s.payload as Record<string, unknown>);
    },
    destroy() {
      destroyed = true;
    },
  };
  return stub;
}

function makeTransportIpc(respond?: (req: unknown) => RpcResponse<unknown>) {
  return makeIpcStub(respond) as unknown as ReturnType<typeof makeIpcStub> & IpcRendererLike;
}

test('invoke 产生 request + response 两条 upload 事件', async () => {
  const ipc = makeTransportIpc(() => ({ ok: true, data: { theme: 'dark' } }));
  const transport = createRpcTransport(ipc);

  await transport.invoke('config', 'get', ['theme']);

  const uploads = ipc.uploads();
  assert.equal(uploads.length, 2);

  const [request, response] = uploads;
  assert.equal(request!.phase, 'request');
  assert.equal(request!.side, 'renderer');
  assert.equal(request!.service, 'config');
  assert.equal(request!.method, 'get');
  assert.deepEqual(request!.payload, ['theme']);
  assert.match(request!.traceId as string, /^[0-9a-f-]{36}$/);
  assert.equal(typeof request!.timestamp, 'number');

  assert.equal(response!.phase, 'response');
  assert.equal(response!.traceId, request!.traceId);
  assert.equal(response!.ok, true);
  assert.equal(typeof response!.duration, 'number');
  assert.ok((response!.duration as number) >= 0);
  // 响应数据随事件上报：面板把「请求参数 + 响应数据」收进同一次调用的详情
  assert.deepEqual(response!.payload, { theme: 'dark' });
});

test('失败响应带 error 且 ok=false', async () => {
  const ipc = makeTransportIpc(() => ({
    ok: false,
    error: { code: 'RPC_HANDLER_ERROR', message: 'boom' },
  }));
  const transport = createRpcTransport(ipc);

  await transport.invoke('chat', 'send', [{ q: 'hi' }]);

  const response = ipc.uploads()[1]!;
  assert.equal(response.ok, false);
  assert.deepEqual(response.error, { code: 'RPC_HANDLER_ERROR', message: 'boom' });
});

test('流式：tap 帧事件回填 traceId，end 帧后映射清理', async () => {
  const ipc = makeTransportIpc(() => ({ ok: true, data: { __stream: 's1' } }));
  const transport = createRpcTransport(ipc);

  await transport.invoke('chat', 'send', []);
  const traceId = ipc.uploads()[0]!.traceId as string;
  const response = ipc.uploads()[1]!;
  assert.equal(response.streamId, 's1');

  ipc.emitStream({ streamId: 's1', kind: 'next', value: { type: 'delta', data: 'a' } });
  const next = ipc.uploads()[2]!;
  assert.equal(next.phase, 'stream-next');
  assert.equal(next.traceId, traceId);
  assert.equal(next.streamId, 's1');
  assert.equal(next.service, 'chat');
  assert.equal(next.method, 'send');
  assert.deepEqual(next.payload, { type: 'delta', data: 'a' });

  ipc.emitStream({ streamId: 's1', kind: 'end', value: { status: 'completed' } });
  const end = ipc.uploads()[3]!;
  assert.equal(end.phase, 'stream-end');
  assert.equal(end.endStatus, 'completed');
  assert.equal(end.ok, true);
  assert.equal(end.traceId, traceId);

  // 映射已清理：后续同 streamId 帧不再产生事件
  ipc.emitStream({ streamId: 's1', kind: 'next', value: { type: 'delta' } });
  assert.equal(ipc.uploads().length, 4);
});

test('流终局 aborted / failed 的事件形状', async () => {
  const ipc = makeTransportIpc(() => ({ ok: true, data: { __stream: 's2' } }));
  const transport = createRpcTransport(ipc);
  await transport.invoke('chat', 'send', []);

  ipc.emitStream({ streamId: 's2', kind: 'end', value: { status: 'aborted' } });
  const aborted = ipc.uploads()[2]!;
  assert.equal(aborted.endStatus, 'aborted');
  assert.equal(aborted.ok, false);
  assert.equal('error' in aborted, false);

  // 新流验证 failed 终局
  const ipc2 = makeTransportIpc(() => ({ ok: true, data: { __stream: 's3' } }));
  const transport2 = createRpcTransport(ipc2);
  await transport2.invoke('chat', 'send', []);
  ipc2.emitStream({
    streamId: 's3',
    kind: 'end',
    value: { status: 'failed', error: { code: 'X', message: 'bad' } },
  });
  const failed = ipc2.uploads()[2]!;
  assert.equal(failed.endStatus, 'failed');
  assert.deepEqual(failed.error, { code: 'X', message: 'bad' });
});

test('多个 onStream 订阅共存时每帧只 record 一次', async () => {
  const ipc = makeTransportIpc(() => ({ ok: true, data: { __stream: 's1' } }));
  const transport = createRpcTransport(ipc);
  await transport.invoke('chat', 'send', []);

  let a = 0;
  let b = 0;
  transport.onStream(() => a++);
  transport.onStream(() => b++);

  ipc.emitStream({ streamId: 's1', kind: 'next', value: { type: 'delta' } });

  // 业务监听各自触发一次，但 tap 与 onStream 无关，只上报一次
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(ipc.uploads().length, 3); // request + response + 1 帧
});

test('重复 createPreloadInspector 不重复注册 tap', async () => {
  const ipc = makeTransportIpc();
  createPreloadInspector(ipc);
  createPreloadInspector(ipc);

  assert.equal(ipc.listenerCount(RPC.STREAM), 1);
});
