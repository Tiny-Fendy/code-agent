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
import type { AgentEvent, AppConfig, ChatSendResult, Logger } from '@code-agent/contracts';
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
import { ChatServiceImpl } from '../../services/ChatServiceImpl';
import { SessionHost } from '../../services/SessionHost';
import { StoragePaths } from '../../../store/StoragePaths';
import { WorkspaceSnapshot } from '../../../store/snapshot';
import { WorkspaceRunDiff } from '../../../store/runDiff';
import { WorkspaceRollback } from '../../../store/rollback';
import { RunTraceWriter, WorkspaceRunTrace } from '../../../store/trace';
import type { SnapshotPort, RunTraceSink } from '@code-agent/agent-core';
import type { RunDiffReader } from '../../../store/runDiff';
import type { RunRollbackReader } from '../../../store/rollback';
import type { RunTraceReader } from '../../../store/trace';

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
  store: InMemorySessionStore;
}

async function createHarness(
  script: MockTurn[],
  options?: {
    delay?: number;
    chunkSize?: number;
    init?: boolean;
    snapshot?: (workspace: string) => SnapshotPort;
    runDiff?: (workspace: string) => RunDiffReader;
    rollback?: (workspace: string) => RunRollbackReader;
    traceSink?: RunTraceSink;
    runTrace?: RunTraceReader;
  },
): Promise<Harness> {
  setMockProvider(new MockProvider(script, options));

  const store = new InMemorySessionStore();
  const host = new SessionHost({
    config: { getCached: () => APP_CONFIG },
    project: { projectPath: workspace },
    logger: new SilentLogger(),
    store,
    ...(options?.snapshot ? { snapshot: options.snapshot } : {}),
    ...(options?.runDiff ? { runDiff: options.runDiff } : {}),
    ...(options?.rollback ? { rollback: options.rollback } : {}),
    ...(options?.traceSink ? { traceSink: options.traceSink } : {}),
    ...(options?.runTrace ? { runTrace: options.runTrace } : {}),
  });
  const chat = new ChatServiceImpl(host);
  const router = new RpcRouter<MainServices>({ serviceKeys: ['chat'] });
  router.registerService('chat', chat);
  if (options?.init !== false) {
    await host.init();
  }

  const transport = createLoopbackTransport(router);
  const client = createRpcClient<MainServices>(transport, { chat: { send: true } });
  return { client, transport, store };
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

function endOf(
  stream: RpcStreamHandle<AgentEvent, ChatSendResult>,
): Promise<StreamEnd<ChatSendResult>> {
  return new Promise((resolve) => stream.onEnd(resolve));
}

/**
 * 等待内核排空收口
 *
 * 取消时 RPC 流立即以 aborted 收口；固化 / 回填是内核在后台完成的事务，
 * 只能在落盘结果里验证，不能指望取消后的流帧。
 */
async function waitForIdle(client: RpcClient<MainServices>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await client.chat.getSession();
    if (info.status === 'idle') return info;
    await sleep(5);
  }
  throw new Error('等待会话回到 idle 超时');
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

    expect(end).toMatchObject({
      status: 'completed',
      result: { status: 'completed', steps: 1, runId: expect.any(String) },
    });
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

    // 决议可能在待决表登记前到达；早到缓冲必须兜住，不允许靠测试 sleep 规避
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
    expect(end).toMatchObject({
      status: 'completed',
      result: { status: 'completed', steps: 2, runId: expect.any(String) },
    });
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
    await waitForIdle(client);
    await expect(client.chat.getSession()).resolves.toMatchObject({ status: 'idle' });
  });
});

describe('全链路 e2e：错误九分类', () => {
  it('流断裂自动重试一次并继续完成，重试对客户端可见', async () => {
    const { client, transport } = await createHarness([
      { error: '输出流意外结束', kind: 'stream_broken' },
      { role: 'assistant', content: '重试后的回答' },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('触发一次流断裂');
    const end = await endOf(stream);
    recorder.off();

    const streamId = streamIdOf(recorder.frames);
    expect(majorSequenceOf(recorder.frames, streamId)).toEqual([
      'llm_retry',
      'text_delta',
      'message_complete',
    ]);
    expect(textOf(recorder.frames, streamId)).toBe('重试后的回答');
    expect(end).toMatchObject({
      status: 'completed',
      result: { status: 'completed', steps: 1, runId: expect.any(String) },
    });
  });

  it('auth 失败不自动重试，llmFailed 明细贯通到流终局', async () => {
    const { client, transport } = await createHarness([
      { error: '认证失败', kind: 'auth', retryable: false, hint: '请检查 API Key' },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('触发鉴权失败');
    const end = await endOf(stream);
    recorder.off();

    expect(sequenceOf(recorder.frames, streamIdOf(recorder.frames))).not.toContain('llm_retry');
    expect(end).toMatchObject({
      status: 'completed',
      result: {
        status: 'llmFailed',
        message: '认证失败',
        kind: 'auth',
        retryable: false,
        attempts: 1,
        hint: '请检查 API Key',
        runId: expect.any(String),
      },
    });
  });
});

describe('全链路 e2e：中断三分类', () => {
  it('流式中断：流立即以 aborted 收口，内核固化部分输出并落盘', async () => {
    const { client, transport, store } = await createHarness(
      [{ role: 'assistant', content: '这是一段会被中断的长文本' }],
      { chunkSize: 1, delay: 5 },
    );
    const recorder = observe(transport);

    const stream = client.chat.send('开始输出');
    await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'text_delta',
    );

    const end = endOf(stream);
    stream.abort();
    expect(await end).toEqual({ status: 'aborted' });
    recorder.off();

    // 取消即收口：固化与收尾不进事件流，而是内核后台完成后落盘
    const info = await waitForIdle(client);
    const loaded = await store.load(info.sessionId);
    expect(loaded.runs[0].outcome).toEqual({ status: 'aborted' });

    const assistant = loaded.runs[0].messages.find((message) => message.role === 'assistant');
    expect(assistant?.interrupted).toBe(true);
    expect(assistant?.content).toContain('（输出被用户中断）');
    expect(assistant?.content).not.toContain('长文本');
  });

  it('已声明未执行：中断后内核补齐 tool 消息并落盘', async () => {
    const { client, transport, store } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-abort-confirm', name: 'run_command', arguments: { command: 'printf never' } },
        ],
      },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('执行一条命令');
    await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'tool_call_confirm',
    );

    const end = endOf(stream);
    stream.abort();
    expect(await end).toEqual({ status: 'aborted' });
    recorder.off();

    const info = await waitForIdle(client);
    const loaded = await store.load(info.sessionId);
    expect(loaded.runs[0].outcome).toEqual({ status: 'aborted' });

    // 协议要求每个 tool_call 都有配对响应，中断也必须补齐后才落盘
    const toolMessages = loaded.runs[0].messages.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].toolCallId).toBe('call-abort-confirm');
    expect(toolMessages[0].content).toContain('任务已中断，工具未执行');
  });

  it('执行中：工具自行收口中断，落盘 interrupted 结果', async () => {
    const { client, transport, store } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-abort-running', name: 'run_command', arguments: { command: 'sleep 0.3' } },
        ],
      },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('执行一条慢命令');
    const confirmFrame = await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'tool_call_confirm',
    );
    const { toolCallId } = (confirmFrame.value as AgentEvent).data as { toolCallId: string };
    await client.chat.confirmTool(toolCallId, true);
    await recorder.waitFor(
      (frame) => frame.kind === 'next' && (frame.value as AgentEvent).type === 'tool_call_start',
    );

    const end = endOf(stream);
    stream.abort();
    expect(await end).toEqual({ status: 'aborted' });
    recorder.off();

    const info = await waitForIdle(client);
    const loaded = await store.load(info.sessionId);
    const toolMessages = loaded.runs[0].messages.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    // run_command 为 abortMode=self：由工具自身给出中断文案
    expect(toolMessages[0].content).toContain('执行被中断');
  });
});

describe('全链路 e2e：会话未初始化', () => {
  it('未 init 直接 send 返回明确业务码，而不是 RPC_HANDLER_ERROR', async () => {
    const { client } = await createHarness([], { init: false });

    const stream = client.chat.send('未初始化就发送');
    const end = await endOf(stream);

    expect(end).toMatchObject({
      status: 'failed',
      error: { code: 'chat.NOT_INITIALIZED' },
    });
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

describe('全链路 e2e：验证与文件改动证据', () => {
  /** 写入已确认的验证命令（等价于用户此前确认过一次） */
  async function seedVerification(command: string) {
    await fs.mkdir(path.join(workspace, '.agent'), { recursive: true });
    await fs.writeFile(
      path.join(workspace, '.agent', 'verification.json'),
      `${JSON.stringify(
        { version: 1, command, source: 'manual', confirmedAt: 1 },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  /** 等到 run_command 的确认帧并放行 */
  async function confirmNextTool(
    client: RpcClient<MainServices>,
    recorder: ReturnType<typeof observe>,
  ) {
    const frame = await recorder.waitFor(
      (item) => item.kind === 'next' && (item.value as AgentEvent).type === 'tool_call_confirm',
    );
    const { toolCallId } = (frame.value as AgentEvent).data as { toolCallId: string };
    await client.chat.confirmTool(toolCallId, true);
  }

  it('执行 scope 中的验证命令，终局带回 verification（passed + 退出码）', async () => {
    await seedVerification('printf e2e-verify');
    const command = 'printf e2e-verify';
    const { client, transport } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-verify', name: 'run_command', arguments: { command } }],
      },
      { role: 'assistant', content: '验证完成' },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('跑验证');
    await confirmNextTool(client, recorder);
    const end = await endOf(stream);
    recorder.off();

    expect(end.status).toBe('completed');
    if (end.status !== 'completed') return;
    expect(end.result.verification).toMatchObject({
      status: 'passed',
      command,
      exitCode: 0,
    });
    expect(end.result.filesChanged).toBeUndefined();
  });

  it('写文件成功时终局带回 filesChanged，且不臆造验证记录', async () => {
    const { client, transport } = await createHarness([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'call-write',
            name: 'write_file',
            arguments: { file_path: 'out.txt', content: 'hi' },
          },
        ],
      },
      { role: 'assistant', content: '已写入' },
    ]);
    const recorder = observe(transport);

    const stream = client.chat.send('写个文件');
    await confirmNextTool(client, recorder);
    const end = await endOf(stream);
    recorder.off();

    expect(end.status).toBe('completed');
    if (end.status !== 'completed') return;
    expect(end.result.filesChanged).toBe(true);
    expect(end.result.verification).toBeUndefined();
  });
});

describe('全链路 e2e：变更审阅与回滚', () => {
  it('写入 → changeSet → getRunDiff → rollback 还原', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-snap-'));
    const paths = new StoragePaths(root);
    const logger = new SilentLogger();
    await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'src', 'a.ts'), 'old\n', 'utf8');

    const { client, transport, store } = await createHarness(
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call-write',
              name: 'write_file',
              arguments: { file_path: 'src/a.ts', content: 'new\n' },
            },
          ],
        },
        { role: 'assistant', content: '完成' },
      ],
      {
        snapshot: (ws) => new WorkspaceSnapshot({ paths, workspace: ws, logger }),
        runDiff: (ws) => new WorkspaceRunDiff({ paths, workspace: ws, logger }),
        rollback: (ws) => new WorkspaceRollback({ paths, workspace: ws, logger }),
      },
    );
    const recorder = observe(transport);

    const stream = client.chat.send('改文件');
    const frame = await recorder.waitFor(
      (item) => item.kind === 'next' && (item.value as AgentEvent).type === 'tool_call_confirm',
    );
    const { toolCallId } = (frame.value as AgentEvent).data as { toolCallId: string };
    await client.chat.confirmTool(toolCallId, true);
    const end = await endOf(stream);
    recorder.off();

    expect(end.status).toBe('completed');
    if (end.status !== 'completed') return;

    const session = await client.chat.getSession();
    const record = (await store.load(session.sessionId)).runs[0]!;
    const expected = { snapshotId: record.runId, files: ['src/a.ts'] };
    expect(record.changeSet).toEqual(expected);
    expect(end.result.changeSet).toEqual(expected);

    // 终局必须带回宿主 runId：前端拿不到它就无法按 Run 读取差异 / 回滚
    const runId = end.result.runId;
    expect(runId).toBe(record.runId);

    const diff = await client.chat.getRunDiff(session.sessionId, runId);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]).toMatchObject({ path: 'src/a.ts', status: 'modified' });
    expect(diff.files[0]?.diff).toContain('- old');
    expect(diff.files[0]?.diff).toContain('+ new');

    const rollback = await client.chat.rollbackRun(session.sessionId, runId, ['src/a.ts']);
    expect(rollback.files).toEqual([{ path: 'src/a.ts', status: 'restored' }]);
    await expect(fs.readFile(path.join(workspace, 'src', 'a.ts'), 'utf8')).resolves.toBe('old\n');

    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('全链路 e2e：运行轨迹', () => {
  it('一轮结束后可按 Run 读取轨迹，且不含正文与工具参数', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-trace-'));
    const paths = new StoragePaths(root);
    const logger = new SilentLogger();
    const writer = new RunTraceWriter({ paths, logger });

    const { client, transport, store } = await createHarness(
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call-write',
              name: 'write_file',
              arguments: { file_path: 'trace.txt', content: 'secret-body' },
            },
          ],
        },
        { role: 'assistant', content: '完成' },
      ],
      {
        traceSink: writer,
        runTrace: new WorkspaceRunTrace({ paths, logger }),
      },
    );

    const recorder = observe(transport);
    const stream = client.chat.send('写文件');
    const frame = await recorder.waitFor(
      (item) => item.kind === 'next' && (item.value as AgentEvent).type === 'tool_call_confirm',
    );
    const { toolCallId } = (frame.value as AgentEvent).data as { toolCallId: string };
    await client.chat.confirmTool(toolCallId, true);
    const end = await endOf(stream);
    recorder.off();
    expect(end.status).toBe('completed');
    if (end.status !== 'completed') return;

    const session = await client.chat.getSession();
    const record = (await store.load(session.sessionId)).runs[0]!;
    // 轨迹按终局带回的宿主 runId 读取（与前端同一条路径）
    expect(end.result.runId).toBe(record.runId);
    await writer.flush();
    const trace = await client.chat.getRunTrace(session.sessionId, end.result.runId);

    expect(trace.status).toBe('complete');
    const types = trace.entries.map((entry) => entry.type);
    expect(types[0]).toBe('run_start');
    expect(types).toContain('tool_start');
    expect(types).toContain('tool_end');
    expect(types.at(-1)).toBe('end');

    const serialized = JSON.stringify(trace.entries);
    expect(serialized).not.toContain('secret-body');
    expect(serialized).not.toContain('trace.txt');

    await fs.rm(root, { recursive: true, force: true });
  });
});
