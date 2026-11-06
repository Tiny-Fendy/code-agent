/**
 * ChatServiceImpl 测试（镜像 src/rpc/services/ChatServiceImpl.ts）
 *
 * 只验证适配层：事件流桥接、终局形态翻译、业务码映射、取消与确认转发。
 * 会话内核由 agent-core 覆盖，宿主适配由 SessionHost.test.ts 覆盖。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, SessionEvent, SessionInfo, SendResult } from '@code-agent/contracts';
import { SessionBusyError, SessionClosedError } from '@code-agent/agent-core';
import type { TurnResult } from '@code-agent/agent-core';

const h = vi.hoisted(() => {
  const streams: Array<any> = [];
  function createRpcStream(gen?: any): any {
    const stream = { gen, abortHooks: [] as Array<() => void>, error: vi.fn(), emit: vi.fn(), end: vi.fn() };
    stream.onAbort = (cb: () => void) => {
      stream.abortHooks.push(cb);
    };
    streams.push(stream);
    return stream;
  }
  return { streams, createRpcStream };
});

vi.mock('@code-agent/rpc/main', () => ({ createRpcStream: h.createRpcStream }));

import { ChatServiceImpl } from '../../../src/rpc/services/ChatServiceImpl';
import type { SessionHost } from '../../../src/rpc/services/SessionHost';

type FakeStream = {
  gen?: AsyncGenerator<AgentEvent, SendResult>;
  abortHooks: Array<() => void>;
  error: ReturnType<typeof vi.fn>;
};

const SESSION_INFO: SessionInfo = {
  sessionId: 's-1',
  status: 'idle',
  scope: { workspace: '/tmp/project', configSnapshot: { model: 'fake-model' } },
};

type Script = () => () => AsyncGenerator<SessionEvent, TurnResult>;

function createHost(script: Script) {
  const host = {
    send: vi.fn((message: string) => {
      void message;
      return script()();
    }),
    abort: vi.fn(),
    confirm: vi.fn(),
    getSessionInfo: vi.fn(() => SESSION_INFO),
  };
  return host;
}

function createService(script: Script) {
  const host = createHost(script);
  return { host, service: new ChatServiceImpl(host as unknown as SessionHost) };
}

beforeEach(() => {
  h.streams.length = 0;
});

describe('ChatServiceImpl.send', () => {
  it('事件逐帧转发，TurnResult 终局透传为 SendResult', async () => {
    const { service } = createService(() => async function* () {
      yield { type: 'text_delta', data: { delta: 'hi' }, sessionId: 's-1', turnId: 't-1' };
      return { turnId: 't-1', outcome: { status: 'completed', steps: 1 } };
    });

    const stream = service.send('hello') as unknown as FakeStream;
    await expect(stream.gen!.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'text_delta', data: { delta: 'hi' } },
    });
    await expect(stream.gen!.next()).resolves.toEqual({
      done: true,
      value: { status: 'completed', steps: 1 },
    });
  });

  it('failed 终局映射为 llmFailed，interrupted 映射为 aborted', async () => {
    const failed = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'failed', message: '引擎异常' } };
    });
    const failedStream = failed.service.send('x') as unknown as FakeStream;
    await expect(failedStream.gen!.next()).resolves.toEqual({
      done: true,
      value: { status: 'llmFailed', message: '引擎异常' },
    });

    const interrupted = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'interrupted' } };
    });
    const interruptedStream = interrupted.service.send('x') as unknown as FakeStream;
    await expect(interruptedStream.gen!.next()).resolves.toEqual({
      done: true,
      value: { status: 'aborted' },
    });
  });

  it('忙锁翻译为 chat.BUSY 失败流', () => {
    const { host } = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });
    host.send.mockImplementation(() => {
      throw new SessionBusyError('s-1', 'running');
    });
    const service = new ChatServiceImpl(host as unknown as SessionHost);

    const stream = service.send('x') as unknown as FakeStream;
    expect(stream.error).toHaveBeenCalledWith({
      code: 'chat.BUSY',
      message: '会话 s-1 当前状态为 running，不能开始新的周转',
    });
  });

  it('已关闭翻译为 chat.CLOSED 失败流', async () => {
    const { host, service } = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });
    host.send.mockImplementation(() => {
      throw new SessionClosedError('s-1');
    });

    const stream = service.send('x') as unknown as FakeStream;
    expect(stream.error).toHaveBeenCalledWith({
      code: 'chat.CLOSED',
      message: '会话 s-1 已关闭，不能继续写入',
    });
  });

  it('注册取消钩子并转发到 host.abort', () => {
    const { host, service } = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });

    const stream = service.send('x') as unknown as FakeStream;
    expect(stream.abortHooks).toHaveLength(1);
    stream.abortHooks[0]();
    expect(host.abort).toHaveBeenCalledTimes(1);
  });
});

describe('ChatServiceImpl 其余方法', () => {
  it('confirmTool 转发给 host.confirm', async () => {
    const { host, service } = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });

    await service.confirmTool('call-1', true);
    expect(host.confirm).toHaveBeenCalledWith('call-1', true);
  });

  it('getSession 返回会话信息', async () => {
    const { service } = createService(() => async function* () {
      return { turnId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });

    await expect(service.getSession()).resolves.toEqual(SESSION_INFO);
  });
});
