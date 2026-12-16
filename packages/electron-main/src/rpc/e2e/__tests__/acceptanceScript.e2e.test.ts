/**
 * 验收剧本端到端（蓝图 §2）
 *
 * 剧本：读代码 → 改 3 个文件 → 跑验证 → 失败 → 自修 → 通过 → 给出 diff → 逐文件审阅 → 回滚。
 * 用 L2 剧本驱动真实工具与真实临时工作区（L2 负责「链路能走通且可重复」，
 * 真实模型走同一条剧本由 L3 承接，见 openspec/systems/evaluation.md）。
 *
 * 断言只落在可观察结果：工具结果、终局、变更集、验证记录、差异、轨迹、回滚后的文件内容。
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AppConfig, ChatSendResult, Logger } from '@code-agent/contracts';
import type { MainServices } from '@code-agent/contracts';
import {
  InMemorySessionStore,
  MockProvider,
  clearMockProvider,
  setMockProvider,
  type MockTurn,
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

const VERIFY_COMMAND = 'node verify.mjs';

/** 初始内容：三个文件都不符合验证要求 */
const INITIAL: Record<string, string> = {
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export const b = 2;\n',
  'src/c.ts': 'export const c = 3;\n',
};

/** 目标内容：验证脚本要求三个文件完全一致 */
const TARGET = 'export const answer = 42;\n';

const VERIFY_SCRIPT = `import { readFileSync } from 'node:fs';

const expected = {
  'src/a.ts': ${JSON.stringify(TARGET)},
  'src/b.ts': ${JSON.stringify(TARGET)},
  'src/c.ts': ${JSON.stringify(TARGET)},
};

let failed = false;
for (const [file, content] of Object.entries(expected)) {
  const actual = readFileSync(file, 'utf8');
  if (actual !== content) {
    console.error(\`✗ \${file}\`);
    failed = true;
    continue;
  }
  console.log(\`✓ \${file}\`);
}

process.exit(failed ? 1 : 0);
`;

/** 剧本：读一个文件 → 改三个 → 验证失败 → 只修 c → 验证通过 → 收尾 */
function acceptanceScript(): MockTurn[] {
  const edit = (id: string, file: string, oldString: string, newString: string): MockTurn => ({
    role: 'assistant',
    content: '',
    toolCalls: [{ id, name: 'edit_file', arguments: { file_path: file, old_string: oldString, new_string: newString } }],
  });

  return [
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-read', name: 'read_file', arguments: { file_path: 'src/a.ts' } }] },
    edit('call-edit-a', 'src/a.ts', 'export const a = 1;', 'export const answer = 42;'),
    edit('call-edit-b', 'src/b.ts', 'export const b = 2;', 'export const answer = 42;'),
    // 故意留下一处错误：第一次验证必须失败
    edit('call-edit-c-bad', 'src/c.ts', 'export const c = 3;', 'export const c = 3; // TODO'),
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-verify-1', name: 'run_command', arguments: { command: VERIFY_COMMAND } }] },
    edit('call-edit-c-fix', 'src/c.ts', 'export const c = 3; // TODO', 'export const answer = 42;'),
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-verify-2', name: 'run_command', arguments: { command: VERIFY_COMMAND } }] },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-finish', name: 'finish', arguments: { summary: '三个文件已统一为 answer = 42，验证通过' } }] },
  ];
}

/** 内存 loopback Transport：invoke 直接进 Router，流帧回推给订阅者 */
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

/** 验收剧本工作区（每个用例一个临时目录） */
let workspace: string;
/** 宿主存储根（快照 / 轨迹），用例结束一并清理 */
const storeRoots: string[] = [];

async function createHarness(script: MockTurn[]): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-acceptance-store-'));
  storeRoots.push(root);
  const paths = new StoragePaths(root);
  const logger = new SilentLogger();

  setMockProvider(new MockProvider(script));
  const store = new InMemorySessionStore();
  const host = new SessionHost({
    config: { getCached: () => APP_CONFIG },
    project: { projectPath: workspace },
    logger,
    store,
    snapshot: (ws) => new WorkspaceSnapshot({ paths, workspace: ws, logger }),
    runDiff: (ws) => new WorkspaceRunDiff({ paths, workspace: ws, logger }),
    rollback: (ws) => new WorkspaceRollback({ paths, workspace: ws, logger }),
    traceSink: new RunTraceWriter({ paths, logger }),
    runTrace: new WorkspaceRunTrace({ paths, logger }),
  });
  await host.init();

  const chat = new ChatServiceImpl(host);
  const router = new RpcRouter<MainServices>({ serviceKeys: ['chat'] });
  router.registerService('chat', chat);
  const transport = createLoopbackTransport(router);
  const client = createRpcClient<MainServices>(transport, { chat: { send: true } });
  return { client, transport, store };
}

/** 流帧记录器 */
function observe(transport: Transport) {
  const frames: StreamFrame[] = [];
  const off = transport.onStream((frame) => frames.push(frame));
  return { frames, off };
}

function endOf(
  stream: RpcStreamHandle<AgentEvent, ChatSendResult>,
): Promise<StreamEnd<ChatSendResult>> {
  return new Promise((resolve) => stream.onEnd(resolve));
}

/** 自动放行所有确认：验收剧本是无人值守回放，确认语义由其他用例覆盖 */
function autoConfirm(client: RpcClient<MainServices>, frames: StreamFrame[]): () => void {
  const handled = new Set<string>();
  const timer = setInterval(() => {
    for (const frame of frames) {
      if (frame.kind !== 'next') continue;
      const event = frame.value as AgentEvent;
      if (event.type !== 'tool_call_confirm') continue;
      const { toolCallId } = event.data as { toolCallId: string };
      if (handled.has(toolCallId)) continue;
      handled.add(toolCallId);
      void client.chat.confirmTool(toolCallId, true);
    }
  }, 5);
  return () => clearInterval(timer);
}

/** 收集指定类型的 Agent 事件 */
function eventsOf(frames: StreamFrame[], type: AgentEvent['type']): AgentEvent[] {
  return frames
    .filter((frame) => frame.kind === 'next')
    .map((frame) => frame.value as AgentEvent)
    .filter((event) => event.type === type);
}

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-acceptance-'));
  for (const [file, content] of Object.entries(INITIAL)) {
    const target = path.join(workspace, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
  await fs.writeFile(path.join(workspace, 'verify.mjs'), VERIFY_SCRIPT, 'utf8');
  // 宿主只认「用户确认过的验证命令」：先写入 .agent 分区
  await fs.mkdir(path.join(workspace, '.agent'), { recursive: true });
  await fs.writeFile(
    path.join(workspace, '.agent', 'verification.json'),
    JSON.stringify({ version: 1, command: VERIFY_COMMAND, source: 'manual', confirmedAt: Date.now() }),
    'utf8',
  );
});

afterEach(async () => {
  clearMockProvider();
  await fs.rm(workspace, { recursive: true, force: true });
  await Promise.all(storeRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('验收剧本端到端', () => {
  it('读代码 → 改 3 文件 → 验证失败 → 自修 → 通过 → diff → 回滚', async () => {
    const { client, transport, store } = await createHarness(acceptanceScript());
    const recorder = observe(transport);
    const stopAutoConfirm = autoConfirm(client, recorder.frames);

    const stream = client.chat.send('把三个文件的常量统一改成 answer = 42，并运行验证命令');
    const end = await endOf(stream);
    stopAutoConfirm();
    recorder.off();

    expect(end.status).toBe('completed');
    if (end.status !== 'completed') return;
    expect(end.result.status).toBe('finished');

    // 1. 验证先失败后通过：run_command 的成功表示「进程跑起来了」，退出码在结果正文里
    const commandResults = eventsOf(recorder.frames, 'tool_call_result')
      .map((event) => event.data as { toolName: string; result: { success: boolean; content: string } })
      .filter((item) => item.toolName === 'run_command');
    expect(commandResults).toHaveLength(2);
    expect(commandResults[0].result.success).toBe(true);
    expect(commandResults[0].result.content).toContain('退出码: 1');
    expect(commandResults[1].result.content).toContain('退出码: 0');

    // 2. 变更集覆盖三个文件，验证记录来自最后一条命中命令
    expect(end.result.filesChanged).toBe(true);
    expect(end.result.changeSet?.files.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(end.result.verification).toMatchObject({
      status: 'passed',
      command: VERIFY_COMMAND,
      exitCode: 0,
    });

    const session = await client.chat.getSession();
    const record = (await store.load(session.sessionId)).runs[0]!;
    expect(record.outcome?.status).toBe('finished');
    expect(record.verification).toMatchObject({ status: 'passed' });

    // 3. 逐文件审阅：三份差异都能单独看到
    const runId = end.result.runId;
    const diff = await client.chat.getRunDiff(session.sessionId, runId);
    expect(diff.files.map((file) => file.path).sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    for (const file of diff.files) {
      expect(file.status).toBe('modified');
      expect(file.diff).toContain('+ export const answer = 42;');
      expect(file.diff).toContain('- export const');
    }

    // 4. 轨迹：两次验证都在，且不含文件正文
    const trace = await client.chat.getRunTrace(session.sessionId, runId);
    expect(trace.status).toBe('complete');
    const runCommands = trace.entries.filter(
      (entry) => entry.type === 'tool_end' && entry.toolName === 'run_command',
    );
    expect(runCommands).toHaveLength(2);
    expect(JSON.stringify(trace.entries)).not.toContain('export const answer');

    // 5. 全部回滚：文件回到本轮之前，差异清空
    const rollback = await client.chat.rollbackRun(session.sessionId, runId);
    expect(rollback.files.map((file) => file.path).sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    for (const [file, content] of Object.entries(INITIAL)) {
      await expect(fs.readFile(path.join(workspace, file), 'utf8')).resolves.toBe(content);
    }
    // 差异按 changeSet 列出（状态按存在性判断），回滚后每个文件的内容差异应为空
    const afterRollback = await client.chat.getRunDiff(session.sessionId, runId);
    expect(afterRollback.files).toHaveLength(3);
    for (const file of afterRollback.files) {
      expect(file.diff ?? '').toBe('');
    }
  });
});
