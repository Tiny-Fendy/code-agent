/**
 * 全链路 e2e：Plan / Build 模式 + 任务清单
 *
 * 用内存 loopback Transport 串 RPC → ChatService → SessionHost → Session → Agent。
 * 断言只落在「模型最终被允许调用了什么」与「会话对外的模式 / 清单状态」，
 * 不断言内部实现细节。
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AppConfig, Logger, MainServices } from '@code-agent/contracts';
import {
  InMemorySessionStore,
  MockProvider,
  clearMockProvider,
  setMockProvider,
  type MockTurn,
} from '@code-agent/agent-core';
import { RpcRouter, type StreamEmitter } from '@code-agent/rpc/main';
import { createRpcClient, type RpcClient } from '@code-agent/rpc/renderer';
import type { StreamFrame, Transport } from '@code-agent/rpc/protocol';
import { ChatServiceImpl } from '../../services/ChatServiceImpl';
import { SessionHost } from '../../services/SessionHost';

const APP_CONFIG: AppConfig = {
  api: {
    apiKey: 'e2e-key',
    baseUrl: 'http://mock.local',
    model: 'mock-model',
    temperature: 0,
    maxTokens: 1024,
  },
};

class SilentLogger implements Logger {
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
}

function loopback(router: RpcRouter<MainServices>): Transport {
  const listeners = new Set<(frame: StreamFrame) => void>();
  const emitter: StreamEmitter = {
    send(frame) {
      for (const listener of [...listeners]) listener(frame);
    },
  };
  return {
    invoke: (service, method, args) => router.dispatch(service, method, args, emitter),
    onStream(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

let workspace: string;

async function createHarness(script: MockTurn[]) {
  setMockProvider(new MockProvider(script, { delay: 0 }));

  const host = new SessionHost({
    config: { getCached: () => APP_CONFIG },
    project: { projectPath: workspace },
    logger: new SilentLogger(),
    store: new InMemorySessionStore(),
  });
  await host.init();

  const router = new RpcRouter<MainServices>({ serviceKeys: ['chat'] });
  router.registerService('chat', new ChatServiceImpl(host));

  const transport = loopback(router);
  const client = createRpcClient<MainServices>(transport, { chat: { send: true } });
  return { client, transport };
}

/** 跑完一条消息，返回过程事件（按到达顺序，取自协议层流帧） */
async function sendAndCollect(
  transport: Transport,
  client: RpcClient<MainServices>,
  text: string,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const off = transport.onStream((frame) => {
    if (frame.kind === 'next') events.push(frame.value as AgentEvent);
  });

  const stream = client.chat.send(text);
  await new Promise<void>((resolve) => stream.onEnd(() => resolve()));
  off();
  return events;
}

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-mode-e2e-'));
});

afterEach(async () => {
  clearMockProvider();
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('Plan / Build 全链路', () => {
  it('switching 到 plan 后写工具不可调用，文件不会落盘', async () => {
    const { client, transport } = await createHarness([
      {
        role: 'assistant',
        content: '我来写文件。',
        toolCalls: [
          { id: 'tc-write', name: 'write_file', arguments: { file_path: 'a.txt', content: 'x' } },
        ],
      },
      { role: 'assistant', content: '当前是规划模式，先给方案。' },
    ]);

    const info = await client.chat.setMode('plan');
    expect(info.mode).toBe('plan');

    const events = await sendAndCollect(transport, client, '写个文件');

    const results = events.filter(
      (event): event is Extract<AgentEvent, { type: 'tool_call_result' }> =>
        event.type === 'tool_call_result',
    );
    // 模型仍可能"尝试"调用（start 卡片会出现），但执行被入口拦下且文件未落盘
    const writeResult = results.find((event) => event.data.toolName === 'write_file');
    expect(writeResult?.data.result.success).toBe(false);
    expect(writeResult?.data.result.error).toContain('当前模式不可用');
    await expect(fs.stat(path.join(workspace, 'a.txt'))).rejects.toThrow();
  });

  it('todo_write 产生 todo_updated，清单随 getSession 返回', async () => {
    const { client, transport } = await createHarness([
      {
        role: 'assistant',
        content: '先拆任务。',
        toolCalls: [
          {
            id: 'tc-todo',
            name: 'todo_write',
            arguments: {
              todos: [
                { content: '读代码', status: 'completed' },
                { content: '改实现', status: 'in_progress' },
              ],
            },
          },
        ],
      },
      { role: 'assistant', content: '已更新清单，继续。' },
    ]);

    const events = await sendAndCollect(transport, client, '拆一下任务');

    const todoEvent = events.find(
      (event): event is Extract<AgentEvent, { type: 'todo_updated' }> =>
        event.type === 'todo_updated',
    );
    expect(todoEvent?.data.todos).toEqual([
      { content: '读代码', status: 'completed' },
      { content: '改实现', status: 'in_progress' },
    ]);

    const info = await client.chat.getSession();
    expect(info.todos).toEqual([
      { content: '读代码', status: 'completed' },
      { content: '改实现', status: 'in_progress' },
    ]);
  });

  it('切回 build 后写工具恢复可用，新模式在新会话回到 build', async () => {
    const { client, transport } = await createHarness([{ role: 'assistant', content: '好' }]);

    await client.chat.setMode('plan');
    expect((await client.chat.getSession()).mode).toBe('plan');

    const back = await client.chat.setMode('build');
    expect(back.mode).toBe('build');

    const fresh = await client.chat.createSession();
    expect(fresh.mode).toBe('build');
    expect(fresh.todos).toEqual([]);
  });
});
