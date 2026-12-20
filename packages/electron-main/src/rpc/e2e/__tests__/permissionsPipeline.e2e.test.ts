/**
 * 全链路 e2e：权限清单 → ToolPolicy → Session → Agent
 *
 * 与 chatPipeline.e2e 同一套路（RPC loopback + MockProvider 剧本），
 * 额外装配真实的 `PermissionsServiceImpl` 与 `PermissionsToolPolicy`，
 * 规则从 `permissions.json` 读，经 RPC 保存后验证生效。
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AgentEvent,
  AppConfig,
  ChatSendResult,
  Logger,
  MainServices,
} from '@code-agent/contracts';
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
import { ChatServiceImpl } from '../../services/ChatServiceImpl';
import { SessionHost } from '../../services/SessionHost';
import { PermissionsServiceImpl } from '../../services/PermissionsServiceImpl';
import { PermissionsToolPolicy } from '../../services/PermissionsToolPolicy';
import { JsonFileStore } from '../../../store/JsonFileStore';
import { StoragePaths } from '../../../store/StoragePaths';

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
  frames: StreamFrame[];
  permissions: PermissionsServiceImpl;
}

async function createHarness(script: MockTurn[]): Promise<Harness> {
  setMockProvider(new MockProvider(script));

  const userData = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-perm-e2e-'));
  const paths = new StoragePaths(userData);
  const logger = new SilentLogger();
  const permissions = new PermissionsServiceImpl({
    paths,
    store: new JsonFileStore(),
    logger,
  });
  await permissions.load();

  const host = new SessionHost({
    config: { getCached: () => APP_CONFIG },
    project: { projectPath: workspace },
    logger,
    store: new InMemorySessionStore(),
    toolPolicy: new PermissionsToolPolicy(() => permissions.getCached()),
  });
  await host.init();

  const router = new RpcRouter<MainServices>({ serviceKeys: ['chat', 'permissions'] });
  router.registerService('chat', new ChatServiceImpl(host));
  router.registerService('permissions', permissions);

  const transport = createLoopbackTransport(router);
  const frames: StreamFrame[] = [];
  transport.onStream((frame) => frames.push(frame));
  const client = createRpcClient<MainServices>(transport, {
    chat: { send: true },
    permissions: {},
  });
  return { client, frames, permissions };
}

function endOf(
  stream: RpcStreamHandle<AgentEvent, ChatSendResult>,
): Promise<StreamEnd<ChatSendResult>> {
  return new Promise((resolve) => stream.onEnd(resolve));
}

function eventsOf(frames: StreamFrame[]): AgentEvent[] {
  return frames
    .filter((frame) => frame.kind === 'next')
    .map((frame) => frame.value as AgentEvent);
}

function hasConfirm(frames: StreamFrame[]): boolean {
  return eventsOf(frames).some((event) => event.type === 'tool_call_confirm');
}

function toolResultError(frames: StreamFrame[]): string | undefined {
  const frame = eventsOf(frames).find((event) => event.type === 'tool_call_result');
  const data = frame?.data as { result?: { success?: boolean; error?: string } } | undefined;
  return data?.result?.error;
}

let workspace: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-perm-ws-'));
});

afterEach(async () => {
  clearMockProvider();
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('全链路 e2e：工具权限', () => {
  it('allow 命中：需要确认的工具不再弹确认，直接执行并落盘', async () => {
    const { client, frames } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-write', name: 'write_file', arguments: { file_path: 'out.txt', content: 'hi' } },
        ],
      },
      { role: 'assistant', content: '已写入' },
    ]);

    await client.permissions.set({ allow: ['write_file'], deny: [] });

    const end = await endOf(client.chat.send('写个文件'));

    expect(end.status).toBe('completed');
    expect(hasConfirm(frames)).toBe(false);
    expect(toolResultError(frames)).toBeUndefined();
    await expect(fs.readFile(path.join(workspace, 'out.txt'), 'utf8')).resolves.toBe('hi');
  });

  it('deny 命中：工具不执行、无确认卡片，直接回填策略拒绝结果', async () => {
    const { client, frames } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-cmd', name: 'run_command', arguments: { command: 'echo hi' } }],
      },
      { role: 'assistant', content: '工具被拒绝，结束' },
    ]);

    await client.permissions.set({ allow: [], deny: ['run_command'] });

    const end = await endOf(client.chat.send('跑条命令'));

    expect(end.status).toBe('completed');
    expect(hasConfirm(frames)).toBe(false);
    expect(toolResultError(frames)).toContain('权限策略');
    expect(eventsOf(frames).some((event) => event.type === 'tool_call_start')).toBe(false);
  });

  it('未命中任何规则：沿用工具元数据，仍然弹确认', async () => {
    const { client, frames } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-write', name: 'write_file', arguments: { file_path: 'out.txt', content: 'hi' } },
        ],
      },
      { role: 'assistant', content: '已写入' },
    ]);

    const stream = client.chat.send('写个文件');

    // 等到确认帧后放行，证明默认路径没有变化
    const deadline = Date.now() + 2000;
    let confirmId: string | undefined;
    while (!confirmId && Date.now() < deadline) {
      const frame = eventsOf(frames).find(
        (event) =>
          event.type === 'tool_call_confirm' &&
          (event.data as { toolCallId?: string }).toolCallId &&
          (event.data as { toolCallId?: string }).toolCallId !== confirmId,
      );
      confirmId = (frame?.data as { toolCallId?: string } | undefined)?.toolCallId;
      if (!confirmId) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(confirmId).toBeDefined();
    await client.chat.confirmTool(confirmId as string, true);

    const end = await endOf(stream);
    expect(end.status).toBe('completed');
    expect(hasConfirm(frames)).toBe(true);
  });

  it('RPC 读取规范化后的规则（deny 优先、控制流工具不入 deny）', async () => {
    const { client } = await createHarness([]);

    await client.permissions.set({
      allow: ['write_file', ' read_file '],
      deny: ['write_file', 'finish'],
    });

    await expect(client.permissions.get()).resolves.toEqual({
      allow: ['read_file'],
      deny: ['write_file'],
    });
  });
});
