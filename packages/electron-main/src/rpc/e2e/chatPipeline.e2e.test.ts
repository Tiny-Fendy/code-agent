/**
 * 全链路 e2e 骨架：RPC 客户端 → Router → ChatService → SessionHost → Session → Agent
 *
 * 用内存 loopback Transport 代替 Electron IPC（协议帧与真实 preload 一致），
 * LLM 由 MockProvider 剧本驱动，不触网。
 *
 * 断言只落在「事件序列 + 终局」，不断言内部类型形状；
 * 目的是先给第四期的错误分类 / 中断语义改造提供回归底座。
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AppConfig, Logger, SendResult } from '@code-agent/contracts';
import type { MainServices } from '@code-agent/contracts';
import type { MockTurn } from '@code-agent/agent-core';
import {
  InMemorySessionStore,
  MockProvider,
  clearMockProvider,
  setMockProvider,
} from '@code-agent/agent-core';
import { RpcRouter, type StreamEmitter } from '@code-agent/rpc/main';
import { createRpcClient, type RpcClient } from '@code-agent/rpc/renderer';
import type {
  RpcStreamHandle,
  StreamEnd,
  StreamFrame,
  Transport,
} from '@code-agent/rpc/protocol';
import { ChatServiceImpl } from '../services/ChatServiceImpl';
import { SessionHost } from '../services/SessionHost';

/** 静默日志：测试只关心事件与终局 */
class SilentLogger implements Logger {
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
}

const APP_CONFIG: AppConfig = {
  api: {
    apiKey: 'e2e-test-key',
    baseUrl: 'http://mock.local',
    model: 'mock-model',
    temperature: 0,
    maxTokens: 1024,
  },
};

/**
 * 内存 loopback Transport：invoke 直接进 Router，流帧回推给订阅者。
 * 与 preload 的真实职责完全一致（分发 + 推帧），只是不跨进程。
 */
function createLoopbackTransport(router: RpcRouter<MainServices>): Transport {
  const listeners = new Set<(frame: StreamFrame) => void>();
  const emitter: StreamEmitter = {
    send(frame) {
      for (const listener of [...listeners]) listener(frame);
    },
  };
  return {
    invoke(service, method, args) {
      return router.dispatch(service, method, args, emitter);
    },
    onStream(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

interface Harness {
  client: RpcClient<MainServices>;
  transport: Transport;
}

async function createHarness(
  script: MockTurn[],
  options?: { delay?: number; chunkSize?: number },
): Promise<Harness> {
  setMockProvider(new MockProvider(script, options));

  const store = new InMemorySessionStore();
  const host = new SessionHost({
    config: { getCached: () => APP_CONFIG },
    project: { projectPath: workspace },
    logger: new SilentLogger(),
    store,
  });
  const chat = new ChatServiceImpl(host);
  const router = new RpcRouter<MainServices>({ serviceKeys: ['chat'] });
  router.registerService('chat', chat);
  await host.init();

  const transport = createLoopbackTransport(router);
  const client = createRpcClient<MainServices>(transport, { chat: { send: true } });
  return { client, transport };
}

/** 流帧记录器：按到达顺序记录，支持等待指定帧 */
function observe(transport: Transport) {
  const frames: StreamFrame[] = [];
  type Waiter = {
    predicate: (frame: StreamFrame) => boolean;
    resolve: (frame: StreamFrame) => void;
  };
  const waiters = new Set<Waiter>();

  const off = transport.onStream((frame) => {
    frames.push(frame);
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(frame)) continue;
      waiters.delete(waiter);
      waiter.resolve(frame);
    }
  });

  function waitFor(
    predicate: (frame: StreamFrame) => boolean,
    timeoutMs = 2000,
  ): Promise<StreamFrame> {
    const existing = frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<StreamFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('等待流帧超时'));
      }, timeoutMs);
      const waiter: Waiter = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      waiters.add(waiter);
    });
  }

  return { frames, waitFor, off };
}

function endOf(stream: RpcStreamHandle<AgentEvent, SendResult>): Promise<StreamEnd<SendResult>> {
  return new Promise((resolve) => stream.onEnd(resolve));
}

function streamIdOf(frames: StreamFrame[]): string {
  const first = frames[0];
  if (!first) throw new Error('没有收到任何流帧');
  return first.streamId;
}

function sequenceOf(frames: StreamFrame[], streamId: string): string[] {
  return frames
    .filter((frame) => frame.streamId === streamId && frame.kind === 'next')
    .map((frame) => (frame.value as AgentEvent).type);
}

/** 连续同类事件折叠为一条，避免把增量切分粒度写进断言 */
function majorSequenceOf(frames: StreamFrame[], streamId: string): string[] {
  const collapsed: string[] = [];
  for (const type of sequenceOf(frames, streamId)) {
    if (collapsed[collapsed.length - 1] !== type) collapsed.push(type);
  }
  return collapsed;
}

function textOf(frames: StreamFrame[], streamId: string): string {
  return frames
    .filter((frame) => frame.streamId === streamId && frame.kind === 'next')
    .map((frame) => frame.value as AgentEvent)
    .filter((event) => event.type === 'text_delta')
    .map((event) => (event.data as { delta: string }).delta)
    .join('');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let workspace: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-e2e-'));
});

afterEach(async () => {
  clearMockProvider();
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('全链路 e2e：send', () => {
  it('文本回复按序到达并以 completed 收口', async () => {
    const { client, transport } = await createHarness(
      [{ role: 'assistant', content: '你好，我是 mock 助手' }],
      { chunkSize: 2 },
    );
    const recorder = observe(transport);

    const stream = client.chat.send('打个招呼');
    const end = await endOf(stream);
    recorder.off();

    expect(end).toEqual({ status: 'completed', result: { status: 'completed', steps: 1 } });
    const streamId = streamIdOf(recorder.frames);
    expect(majorSequenceOf(recorder.frames, streamId)).toEqual([
      'text_delta',
      'message_complete',
    ]);
    expect(textOf(recorder.frames, streamId)).toBe('你好，我是 mock 助手');
  });
});

describe('全链路 e2e：confirm', () => {
  it('确认通过后工具执行并完成第二轮', async () => {
    const { client, transport } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-confirm-1', name: 'run_command', arguments: { command: 'printf e2e-ok' } },
        ],
      },
      { role: 'assistant', content: '命令已执行' },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('执行一条命令');
    const confirmFrame = await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'tool_call_confirm',
    );
    const { toolCallId } = (confirmFrame.value as AgentEvent).data as { toolCallId: string };

    // 让内核把待决确认登记完成后再投递决议（见回报中的时序隐患）
    await sleep(0);
    await client.chat.confirmTool(toolCallId, true);

    const end = await endOf(stream);
    recorder.off();

    const streamId = streamIdOf(recorder.frames);
    expect(majorSequenceOf(recorder.frames, streamId)).toEqual([
      'tool_call_delta',
      'message_complete',
      'tool_call_confirm',
      'tool_call_start',
      'tool_call_result',
      'text_delta',
      'message_complete',
    ]);
    expect(textOf(recorder.frames, streamId)).toBe('命令已执行');
    expect(end).toEqual({ status: 'completed', result: { status: 'completed', steps: 2 } });
  });
});

describe('全链路 e2e：abort', () => {
  it('取消后终局为 aborted，且不再推后续事件', async () => {
    const { client, transport } = await createHarness(
      [{ role: 'assistant', content: '这是一段足够长的文本，用于验证中断后停止推送' }],
      { chunkSize: 1, delay: 5 },
    );
    const recorder = observe(transport);

    const stream = client.chat.send('开始一段长回复');
    await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'text_delta',
    );

    const end = endOf(stream);
    stream.abort();
    const terminal = await end;

    const nextCount = recorder.frames.filter((frame) => frame.kind === 'next').length;
    await sleep(50);
    const nextCountLater = recorder.frames.filter((frame) => frame.kind === 'next').length;
    recorder.off();

    expect(terminal).toEqual({ status: 'aborted' });
    expect(nextCountLater).toBe(nextCount);

    // 链路收口后会话回到 idle，可以继续下一轮
    await sleep(20);
    await expect(client.chat.getSession()).resolves.toMatchObject({ status: 'idle' });
  });
});

describe('全链路 e2e：busy', () => {
  it('轮次进行中再次发送以 chat.BUSY 失败收口', async () => {
    const { client, transport } = await createHarness(
      [{ role: 'assistant', content: '占用中的长回复，用于制造忙锁' }],
      { chunkSize: 1, delay: 10 },
    );
    const recorder = observe(transport);

    const first = client.chat.send('第一轮');
    await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'text_delta',
    );

    const second = client.chat.send('第二轮');
    const secondEnd = await endOf(second);
    expect(secondEnd).toMatchObject({
      status: 'failed',
      error: { code: 'chat.BUSY' },
    });

    first.abort();
    await endOf(first);
    recorder.off();
  });
});
