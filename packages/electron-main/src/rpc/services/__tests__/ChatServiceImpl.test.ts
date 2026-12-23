/**
 * ChatServiceImpl 测试（镜像 src/rpc/services/ChatServiceImpl.ts）
 *
 * 只验证适配层：事件流桥接、终局形态翻译、业务码映射、取消与确认转发。
 * 会话内核由 agent-core 覆盖，宿主适配由 SessionHost.test.ts 覆盖。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentEvent,
  SessionEvent,
  SessionInfo,
  SendResult,
  UserInputRequest,
  UserInputResponse,
} from '@code-agent/contracts';
import { SessionBusyError, SessionClosedError } from '@code-agent/agent-core';
import type { RunResult } from '@code-agent/agent-core';

const h = vi.hoisted(() => {
  const streams: Array<any> = [];
  function createRpcStream(gen?: any): any {
    const stream: any = { gen, abortHooks: [] as Array<() => void>, error: vi.fn(), emit: vi.fn(), end: vi.fn() };
    stream.onAbort = (cb: () => void) => {
      stream.abortHooks.push(cb);
    };
    streams.push(stream);
    return stream;
  }
  return { streams, createRpcStream };
});

vi.mock('@code-agent/rpc/main', () => ({ createRpcStream: h.createRpcStream }));

import { ChatServiceImpl } from '../ChatServiceImpl';
import type { SessionHost } from '../SessionHost';

type FakeStream = {
  gen?: AsyncGenerator<AgentEvent, SendResult>;
  abortHooks: Array<() => void>;
  error: ReturnType<typeof vi.fn>;
};

const SESSION_INFO: SessionInfo = {
  sessionId: 's-1',
  status: 'idle',
  scope: { workspace: '/tmp/project', configSnapshot: { model: 'fake-model' } },
  mode: 'build',
  todos: [],
};

type Script = () => () => AsyncGenerator<SessionEvent, RunResult>;

function createHost(script: Script) {
  let askHandler: ((request: UserInputRequest) => Promise<UserInputResponse>) | null = null;
  const host = {
    send: vi.fn((message: string) => {
      void message;
      return script()();
    }),
    abort: vi.fn(),
    confirm: vi.fn(),
    getSessionInfo: vi.fn(() => SESSION_INFO),
    recover: vi.fn(async () => {}),
    setMode: vi.fn(async (mode: SessionInfo['mode']) => ({ ...SESSION_INFO, mode })),
    setAskUserHandler: vi.fn((handler: typeof askHandler) => {
      askHandler = handler;
    }),
  };
  const ask = (request: UserInputRequest): Promise<UserInputResponse> => {
    if (!askHandler) throw new Error('端口未绑定');
    return askHandler(request);
  };
  return { host, ask };
}

function createService(script: Script, options?: ConstructorParameters<typeof ChatServiceImpl>[1]) {
  const { host, ask } = createHost(script);
  return { host, ask, service: new ChatServiceImpl(host as unknown as SessionHost, options) };
}

beforeEach(() => {
  h.streams.length = 0;
});

describe('ChatServiceImpl.send', () => {
  it('事件逐帧转发，RunResult 终局透传为 SendResult', async () => {
    const { service } = createService(() => async function* () {
      yield { type: 'text_delta', data: { delta: 'hi', step: 1, attempt: 1 }, sessionId: 's-1', runId: 't-1' };
      return { runId: 't-1', outcome: { status: 'completed', steps: 1 } };
    });

    const stream = service.send('hello') as unknown as FakeStream;
    await expect(stream.gen!.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'text_delta', data: { delta: 'hi', step: 1, attempt: 1 } },
    });
    await expect(stream.gen!.next()).resolves.toEqual({
      done: true,
      value: { status: 'completed', steps: 1, runId: 't-1' },
    });
  });

  it('终局携带的本轮证据合并进 SendResult', async () => {
    const { service } = createService(() => async function* () {
      return {
        runId: 't-1',
        outcome: { status: 'completed', steps: 1 },
        verification: {
          status: 'passed',
          command: 'pnpm test',
          exitCode: 0,
          verifiedAt: 1,
        },
        filesChanged: true,
      };
    });

    const stream = service.send('x') as unknown as FakeStream;
    await expect(stream.gen!.next()).resolves.toEqual({
      done: true,
      value: {
        status: 'completed',
        steps: 1,
        runId: 't-1',
        verification: {
          status: 'passed',
          command: 'pnpm test',
          exitCode: 0,
          verifiedAt: 1,
        },
        filesChanged: true,
      },
    });
  });

  it('failed 终局映射为 llmFailed，interrupted 映射为 aborted', async () => {
    const failed = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'failed', message: '引擎异常' } };
    });
    const failedStream = failed.service.send('x') as unknown as FakeStream;
    await expect(failedStream.gen!.next()).resolves.toEqual({
      done: true,
      value: { status: 'llmFailed', message: '引擎异常', runId: 't-1' },
    });

    const interrupted = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'interrupted' } };
    });
    const interruptedStream = interrupted.service.send('x') as unknown as FakeStream;
    await expect(interruptedStream.gen!.next()).resolves.toEqual({
      done: true,
      value: { status: 'aborted', runId: 't-1' },
    });
  });

  it('忙锁翻译为 chat.BUSY 失败流', () => {
    const { host } = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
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
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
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
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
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
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });

    await service.confirmTool('call-1', true);
    expect(host.confirm).toHaveBeenCalledWith('call-1', true);
  });

  it('getSession 返回会话信息', async () => {
    const { service } = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });

    await expect(service.getSession()).resolves.toEqual(SESSION_INFO);
  });

  it('recover 收口宿主遗留轮次并返回最新会话信息', async () => {
    const { host, service } = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });

    await expect(service.recover()).resolves.toEqual(SESSION_INFO);
    expect(host.recover).toHaveBeenCalledTimes(1);
  });

  it('setMode 转发给宿主并返回切换后的会话信息', async () => {
    const { host, service } = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });
    host.setMode.mockResolvedValue({ ...SESSION_INFO, mode: 'plan' });

    await expect(service.setMode('plan')).resolves.toMatchObject({ mode: 'plan' });
    expect(host.setMode).toHaveBeenCalledWith('plan');
  });

  it('setMode 的内核异常原样抛给 RPC 层（忙锁由信封承载）', async () => {
    const { host, service } = createService(() => async function* () {
      return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
    });
    host.setMode.mockRejectedValue(new Error('会话处于 running 状态'));

    await expect(service.setMode('plan')).rejects.toThrow('running');
  });
});

describe('ChatServiceImpl ask_user', () => {
  const idleScript: Script = () => async function* () {
    return { runId: 't-1', outcome: { status: 'completed', steps: 0 } };
  };

  it('构造时把 onAskUser 端口交给宿主', () => {
    const { host } = createService(idleScript);
    expect(host.setAskUserHandler).toHaveBeenCalledTimes(1);
    expect(host.setAskUserHandler.mock.calls[0]![0]).toBeTypeOf('function');
  });

  it('回答按 toolCallId 回到挂起的提问', async () => {
    const { service, ask } = createService(idleScript);
    const answer = ask({ toolCallId: 'call-1', question: '选哪个？' });

    await service.answerUserInput('call-1', { selected: ['Vitest'] });
    await expect(answer).resolves.toEqual({ selected: ['Vitest'] });
  });

  it('未知 toolCallId 静默忽略，不误伤挂起项', async () => {
    const { service, ask } = createService(idleScript);
    const answer = ask({ toolCallId: 'call-1', question: 'q' });

    await service.answerUserInput('call-404', { text: '幽灵回答' });
    await service.answerUserInput('call-1', { text: '真回答' });

    await expect(answer).resolves.toEqual({ text: '真回答' });
  });

  it('重复提交只认第一次', async () => {
    const { service, ask } = createService(idleScript);
    const answer = ask({ toolCallId: 'call-1', question: 'q' });

    await service.answerUserInput('call-1', { text: '第一次' });
    await expect(service.answerUserInput('call-1', { text: '第二次' })).resolves.toBeUndefined();

    await expect(answer).resolves.toEqual({ text: '第一次' });
  });

  it('取消流时以未作答收口', async () => {
    const { service, ask, host } = createService(idleScript);
    const stream = service.send('x') as unknown as FakeStream;
    const answer = ask({ toolCallId: 'call-1', question: 'q' });

    stream.abortHooks[0]!();

    await expect(answer).resolves.toEqual({});
    expect(host.abort).toHaveBeenCalledTimes(1);
  });

  it('流终局时未答项收口，不挂起', async () => {
    const { service, ask } = createService(idleScript);
    const answer = ask({ toolCallId: 'call-1', question: 'q' });

    const stream = service.send('x') as unknown as FakeStream;
    await stream.gen!.next();

    await expect(answer).resolves.toEqual({});
  });

  it('外部 onAskUser 优先于待答表', async () => {
    const onAskUser = vi.fn(async () => ({ text: '外部通道' }));
    const { service, ask } = createService(idleScript, { onAskUser });

    await expect(ask({ toolCallId: 'call-1', question: 'q' })).resolves.toEqual({
      text: '外部通道',
    });
    // 外部通道下不登记待答项，RPC 回答为无操作
    await expect(service.answerUserInput('call-1', { text: 'ignored' })).resolves.toBeUndefined();
    expect(onAskUser).toHaveBeenCalledTimes(1);
  });

  it('超时按未作答收口', async () => {
    vi.useFakeTimers();
    try {
      const { ask } = createService(idleScript);
      const answer = ask({ toolCallId: 'call-1', question: 'q' });

      await vi.advanceTimersByTimeAsync(5 * 60_000);

      await expect(answer).resolves.toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });
});
