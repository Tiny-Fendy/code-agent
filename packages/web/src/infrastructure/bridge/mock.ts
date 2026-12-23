/**
 * 纯 Web 模式的 mock Transport（v2）
 *
 * 完全自实现 Transport 接口（invoke / onStream），不依赖 @code-agent/rpc/mock 框架，
 * 以便支持工具确认流的挂起-恢复时序。
 *
 * 三种终局均可触发：
 * - 默认：事件序列推完 → end{completed, result: SendResult.completed}
 * - 消息以 "/fail" 开头：推送事件后 end{completed, result: llmFailed}
 *   （对齐真实链路：Agent 的 LLM 失败是业务终局，随 completed 帧的 result 表达）
 * - 消息以 "/tool" 开头：模拟工具确认流——推 tool_call_start → tool_call_confirm，
 *   然后挂起等待 confirmTool 决策；放行推 tool_call_result，拒绝推文本说明。
 * - 消息以 "/verify-pass" / "/verify-fail" 开头：模拟验证剧本，终局带 verification 证据
 * - 消息以 "/change" 开头：模拟变更剧本，终局带 changeSet，可在「查看变更」里审阅并回滚
 * - 消息以 "/conflict" 开头：模拟写冲突剧本，write_file 失败并附「读取时 vs 当前」行级差异
 * - 消息以 "/danger" 开头：破坏性命令剧本，确认卡片带 destructive 标记（「不可回滚」提示）
 * - 调用句柄 abort()：end{aborted}，泵送立即停止
 */

import type { Transport, StreamFrame, RpcResponse } from '@code-agent/rpc/protocol';
import {
  DEFAULT_CONFIG,
  type AgentEvent,
  type AgentMode,
  type AppConfig,
  type ChatSendResult,
  type FileDiff,
  type FileNode,
  type PermissionRules,
  type PermissionToolInfo,
  type SessionSummary,
  type TodoItem,
  type TranscriptMessage,
  type UserInputResponse,
  type VerificationConfig,
  type VerificationSuggestion,
} from '@code-agent/contracts';

type SendResult = ChatSendResult;

/** 构造一条假的 Agent 事件序列：回显用户消息，模拟流式输出（不含终局事件） */
function buildFakeEvents(userMessage: string): AgentEvent[] {
  const reply = `收到你的消息：「${userMessage}」\n我是 mock 模式下的假 Agent，用于在浏览器里调试 UI。`;
  const chunks: string[] = [];
  for (let i = 0; i < reply.length; i += 4) chunks.push(reply.slice(i, i + 4));

  const events: AgentEvent[] = chunks.map((delta) => ({
    type: 'text_delta',
    data: { delta, step: 1, attempt: 1 },
  }));
  events.push({
    type: 'message_complete',
    data: { message: { role: 'assistant', content: reply }, step: 1, attempt: 1 },
  });
  return events;
}

/** 工具确认流的挂起决策 */
interface ConfirmDecision {
  resolve: (ok: boolean) => void;
  promise: Promise<boolean>;
}

/** ask_user 流的挂起决策 */
interface AskDecision {
  resolve: (response: UserInputResponse) => void;
  promise: Promise<UserInputResponse>;
}

// ---- 假项目（纯浏览器调试文件树与预览） ----

const DEMO_ROOT = '/Users/tiny/Project/demo';

// ---- 权限规则（浏览器 mock：内存态，刷新后回到空规则） ----

let permissionRules: PermissionRules = { allow: [], deny: [] };

/** 与真实工具同名的演示清单：覆盖只读 / 需确认 / 高危 / 控制流四类标签 */
const MOCK_PERMISSION_TOOLS: PermissionToolInfo[] = [
  { name: 'read_file', description: '读取文件', readOnly: true, destructive: false, requiresConfirmation: false, protectedTool: false },
  { name: 'write_file', description: '写入文件', readOnly: false, destructive: false, requiresConfirmation: true, protectedTool: false },
  { name: 'edit_file', description: '编辑文件', readOnly: false, destructive: false, requiresConfirmation: true, protectedTool: false },
  { name: 'run_command', description: '执行命令', readOnly: false, destructive: true, requiresConfirmation: true, protectedTool: false },
  { name: 'finish', description: '结束任务', readOnly: true, destructive: false, requiresConfirmation: false, protectedTool: true },
  { name: 'ask_user', description: '向用户提问', readOnly: true, destructive: false, requiresConfirmation: false, protectedTool: true },
];

const FAKE_TREE: FileNode[] = [
  {
    name: 'src',
    path: `${DEMO_ROOT}/src`,
    type: 'directory',
    children: [
      { name: 'index.ts', path: `${DEMO_ROOT}/src/index.ts`, type: 'file' },
      { name: 'app.tsx', path: `${DEMO_ROOT}/src/app.tsx`, type: 'file' },
      { name: 'styles.css', path: `${DEMO_ROOT}/src/styles.css`, type: 'file' },
      {
        name: 'utils',
        path: `${DEMO_ROOT}/src/utils`,
        type: 'directory',
        children: [{ name: 'format.ts', path: `${DEMO_ROOT}/src/utils/format.ts`, type: 'file' }],
      },
    ],
  },
  { name: 'package.json', path: `${DEMO_ROOT}/package.json`, type: 'file' },
  { name: 'README.md', path: `${DEMO_ROOT}/README.md`, type: 'file' },
];

const FAKE_CONTENT: Record<string, string> = {
  [`${DEMO_ROOT}/src/index.ts`]: `import { createApp } from './app';

const app = createApp({ port: 3000 });

app.listen(() => {
  console.log('demo server started');
});
`,
  [`${DEMO_ROOT}/src/app.tsx`]: `import { useState } from 'react';

export function Counter() {
  const [count, setCount] = useState(0);

  return (
    <button onClick={() => setCount((c) => c + 1)}>
      点击次数：{count}
    </button>
  );
}
`,
  [`${DEMO_ROOT}/src/styles.css`]: `:root {
  --brand: #12b886;
}

.button {
  padding: 6px 14px;
  border-radius: 6px;
  background: var(--brand);
  color: #fff;
}
`,
  [`${DEMO_ROOT}/src/utils/format.ts`]: `export function formatBytes(bytes: number): string {
  if (bytes < 1024) return \`\${bytes} B\`;
  const kb = bytes / 1024;
  if (kb < 1024) return \`\${kb.toFixed(1)} KB\`;
  return \`\${(kb / 1024).toFixed(1)} MB\`;
}
`,
  [`${DEMO_ROOT}/package.json`]: `{
  "name": "demo",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "dev": "vite",
    "build": "tsc -b && vite build"
  }
}
`,
  [`${DEMO_ROOT}/README.md`]: `# Demo 项目

用于验证文件预览的假项目。

## 启动

\`\`\`bash
pnpm install
pnpm dev
\`\`\`

## 说明

- 文件内容全部来自 mock transport
- 仅支持只读预览
`,
};

function makeConfirmDecision(): ConfirmDecision {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => (resolve = r));
  return { resolve, promise };
}

function makeAskDecision(): AskDecision {
  let resolve!: (response: UserInputResponse) => void;
  const promise = new Promise<UserInputResponse>((r) => (resolve = r));
  return { resolve, promise };
}

/** 验证路径的假建议：mock 不以真实工作区探测，直接给一条可确认的命令 */
const MOCK_VERIFICATION_SUGGESTIONS: VerificationSuggestion[] = [
  { command: 'pnpm test', source: 'memory', detail: 'AGENTS.md 中的验证命令约定（mock）' },
  { command: 'pnpm vitest run', source: 'ci', detail: '.github/workflows/ci.yml 中执行的测试步骤（mock）' },
];

/** 默认演示差异：任何一轮都能看到一条「修改」 */
const DEFAULT_RUN_DIFF: FileDiff[] = [
  {
    path: 'src/demo.ts',
    status: 'modified',
    diff: '  const a = 1\n- const b = 2\n+ const b = 3',
  },
];

/** /change 剧本的差异：与终局 changeSet 的文件列表一一对应 */
const CHANGE_RUN_DIFF: FileDiff[] = [
  ...DEFAULT_RUN_DIFF,
  {
    path: 'docs/usage.md',
    status: 'added',
    diff: ['+ # 用法', '+', '+ 运行 `pnpm dev` 启动本地调试。'].join('\n'),
  },
];

/** /conflict 剧本的冲突提示：对齐内核 formatConflict 的文案与行级差异格式 */
const CONFLICT_MESSAGE = [
  '文件在 Agent 读取后已被外部修改，已中止写入以避免覆盖。请重新读取后再修改。',
  '',
  '@@ 行 2 @@',
  '- export const version = 1;',
  '+ export const version = 2;',
].join('\n');

export function createMockTransport(): Transport {
  let configStore: AppConfig = structuredClone(DEFAULT_CONFIG);
  let pendingConfirm: ConfirmDecision | null = null;
  let pendingAsk: AskDecision | null = null;
  /** 验证命令：null 表示尚未确认（首次打开项目的状态） */
  let mockVerification: VerificationConfig | null = null;
  /** 当前 Run 的演示差异：/change 剧本替换它，回滚后按文件移除（对齐真实「回滚即无差异」） */
  let mockRunDiffs: FileDiff[] = structuredClone(DEFAULT_RUN_DIFF);

  // 历史会话假数据：验证列表、只读流水与新建会话交互
  let activeSessionId = 'mock-session-1';
  let sessionSeq = 1;
  /** 会话模式与任务清单：浏览器 mock 无内核，用模块态模拟 */
  let mockMode: AgentMode = 'build';
  let mockTodos: TodoItem[] = [];
  /** 宿主侧 Run id：每轮自增，终局带回（对齐真实链路，前端按它读差异 / 轨迹） */
  let runSeq = 0;
  const mockSessions: SessionSummary[] = [
    {
      sessionId: 'mock-session-1',
      status: 'idle',
      workspace: DEMO_ROOT,
      model: 'mock',
      createdAt: Date.now() - 3_600_000,
      updatedAt: Date.now() - 120_000,
      runCount: 2,
    },
    {
      sessionId: 'mock-session-0',
      status: 'closed',
      workspace: DEMO_ROOT,
      model: 'mock-old',
      createdAt: Date.now() - 86_400_000,
      updatedAt: Date.now() - 7_200_000,
      runCount: 7,
    },
  ];
  const mockTranscripts: Record<string, TranscriptMessage[]> = {
    'mock-session-1': [
      { id: 'm1', role: 'user', text: '帮我看看这个项目的入口文件' },
      { id: 'm2', role: 'assistant', text: '入口在 packages/web/src/main.tsx，负责挂载 App。' },
    ],
    'mock-session-0': [
      { id: 'm1', role: 'user', text: '上次那个存储迁移做到哪了？' },
      { id: 'm2', role: 'assistant', text: 'JsonSessionStore 已接上，ConfigServiceImpl 也已迁移。' },
    ],
  };

  const listeners = new Set<(frame: StreamFrame) => void>();
  /** streamId → 是否已取消 */
  const aborted = new Map<string, boolean>();

  const emit = (frame: StreamFrame) => {
    for (const cb of listeners) cb(frame);
  };

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 泵送普通脚本事件 */
  const pumpScript = (
    streamId: string,
    events: AgentEvent[],
    intervalMs: number,
    end: { status: 'completed'; result: SendResult } | { status: 'failed'; error: { code: string; message: string } },
  ) => {
    void (async () => {
      for (const event of events) {
        if (intervalMs) await delay(intervalMs);
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      }
      if (aborted.get(streamId)) return;
      emit({ streamId, kind: 'end', value: end });
    })();
  };

  /** 泵送工具确认流 */
  const pumpToolConfirm = (streamId: string, decision: ConfirmDecision, runId: string) => {
    void (async () => {
      const push = (event: AgentEvent) => {
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      };

      push({ type: 'text_delta', data: { delta: '我需要执行一个工具来帮助你。', step: 1, attempt: 1 } });
      await delay(300);

      push({
        type: 'tool_call_start',
        data: {
          toolCallId: 'mock-tool-1',
          toolName: 'read_file',
          arguments: { path: '/Users/tiny/Project/demo/src/index.ts' },
        },
      });
      await delay(200);

      push({
        type: 'tool_call_confirm',
        data: {
          toolCallId: 'mock-tool-1',
          toolName: 'read_file',
          arguments: { path: '/Users/tiny/Project/demo/src/index.ts' },
        },
      });

      // 挂起等待用户决策
      const ok = await decision.promise;
      if (aborted.get(streamId)) return;

      if (ok) {
        push({
          type: 'tool_call_result',
          data: {
            toolCallId: 'mock-tool-1',
            toolName: 'read_file',
            result: {
              success: true,
              content: 'export function main() {\n  console.log("hello");\n}',
            },
          },
        });
        await delay(200);
        push({ type: 'text_delta', data: { delta: '\n文件读取成功，内容如上。', step: 1, attempt: 1 } });
      } else {
        push({ type: 'text_delta', data: { delta: '\n好的，我跳过了文件读取。', step: 1, attempt: 1 } });
      }

      push({
        type: 'message_complete',
        data: {
          message: { role: 'assistant', content: '工具调用流程结束。' },
          step: 1,
          attempt: 1,
        },
      });

      if (aborted.get(streamId)) return;
      emit({
        streamId,
        kind: 'end',
        value: { status: 'completed', result: { status: 'completed', steps: 1, runId } },
      });
    })();
  };

  /** 泵送破坏性命令流：确认卡片应标注「此操作无法通过回滚撤销」 */
  const pumpDanger = (streamId: string, decision: ConfirmDecision, runId: string) => {
    void (async () => {
      const push = (event: AgentEvent) => {
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      };
      const command = 'rm -rf dist';

      push({ type: 'text_delta', data: { delta: '我先清理一下旧的构建产物。', step: 1, attempt: 1 } });
      await delay(200);
      push({
        type: 'tool_call_start',
        data: {
          toolCallId: 'mock-danger-1',
          toolName: 'run_command',
          arguments: { command },
          destructive: true,
        },
      });
      await delay(200);
      push({
        type: 'tool_call_confirm',
        data: {
          toolCallId: 'mock-danger-1',
          toolName: 'run_command',
          arguments: { command },
          destructive: true,
        },
      });

      const ok = await decision.promise;
      if (aborted.get(streamId)) return;

      push({
        type: 'tool_call_result',
        data: {
          toolCallId: 'mock-danger-1',
          toolName: 'run_command',
          result: ok
            ? { success: true, content: '已删除 dist\n退出码: 0' }
            : { success: false, content: '', error: '用户拒绝执行' },
        },
      });
      await delay(200);
      push({
        type: 'text_delta',
        data: { delta: ok ? '\n清理完成。' : '\n好的，命令未执行。', step: 1, attempt: 1 },
      });
      push({
        type: 'message_complete',
        data: { message: { role: 'assistant', content: '命令流程结束' }, step: 1, attempt: 1 },
      });

      if (aborted.get(streamId)) return;
      emit({
        streamId,
        kind: 'end',
        value: { status: 'completed', result: { status: 'completed', steps: 1, runId } },
      });
    })();
  };

  /** 泵送 ask_user 流：问题随 tool_call_start 送达，挂起等待 answerUserInput */
  const pumpAskUser = (streamId: string, decision: AskDecision, runId: string) => {
    void (async () => {
      const push = (event: AgentEvent) => {
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      };

      push({ type: 'text_delta', data: { delta: '我需要先确认一下你的偏好。', step: 1, attempt: 1 } });
      await delay(200);

      push({
        type: 'tool_call_start',
        data: {
          toolCallId: 'mock-ask-1',
          toolName: 'ask_user',
          arguments: {
            question: '你更倾向哪种测试方案？',
            options: [
              { label: '统一 Vitest', description: '五个包共用一套运行器' },
              { label: '保持 node:test', description: '零额外依赖' },
            ],
            allowMultiple: false,
          },
        },
      });

      const response = await decision.promise;
      if (aborted.get(streamId)) return;

      const content = response.text
        ? `用户输入：${response.text}`
        : response.selected?.length
          ? `用户选择：${response.selected.join('、')}`
          : '用户未作出选择';
      push({
        type: 'tool_call_result',
        data: {
          toolCallId: 'mock-ask-1',
          toolName: 'ask_user',
          result: { success: true, content },
        },
      });
      await delay(200);
      push({ type: 'text_delta', data: { delta: '\n已记录你的选择。', step: 1, attempt: 1 } });
      push({
        type: 'message_complete',
        data: { message: { role: 'assistant', content: '问答流程结束。' }, step: 1, attempt: 1 },
      });
      emit({
        streamId,
        kind: 'end',
        value: { status: 'completed', result: { status: 'completed', steps: 1, runId } },
      });
    })();
  };

  /** 泵送验证剧本：执行 run_command 后以 verification 证据收口（模拟真实终局） */
  const pumpVerification = (streamId: string, pass: boolean, runId: string) => {
    void (async () => {
      const push = (event: AgentEvent) => {
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      };
      const command = 'pnpm test';
      const exitCode = pass ? 0 : 1;

      push({ type: 'text_delta', data: { delta: '我先跑一遍验证命令确认改动。', step: 1, attempt: 1 } });
      await delay(200);
      push({
        type: 'tool_call_start',
        data: { toolCallId: 'mock-verify-1', toolName: 'run_command', arguments: { command } },
      });
      await delay(200);
      push({
        type: 'tool_call_result',
        data: {
          toolCallId: 'mock-verify-1',
          toolName: 'run_command',
          result: {
            success: pass,
            content: pass ? '全部通过\n退出码: 0' : '1 个用例失败\n退出码: 1',
          },
        },
      });
      await delay(200);
      push({
        type: 'text_delta',
        data: {
          delta: pass ? '验证通过，改动可用。' : '验证未通过，需要修复后重跑。',
          step: 1,
          attempt: 1,
        },
      });
      push({
        type: 'message_complete',
        data: { message: { role: 'assistant', content: '验证完成' }, step: 1, attempt: 1 },
      });

      if (aborted.get(streamId)) return;
      emit({
        streamId,
        kind: 'end',
        value: {
          status: 'completed',
          result: {
            status: 'completed',
            steps: 1,
            runId,
            verification: {
              status: pass ? 'passed' : 'failed',
              command,
              exitCode,
              verifiedAt: Date.now(),
            },
            filesChanged: true,
            // 演示 Run 详情：与 getRunDiff 的 mock 返回保持一致
            changeSet: { snapshotId: 'mock-snapshot', files: ['src/demo.ts'] },
          },
        },
      });
    })();
  };

  /** 泵送变更剧本：写入成功并带 changeSet，用于演示「查看变更 → 回滚」 */
  const pumpChange = (streamId: string, runId: string) => {
    void (async () => {
      const push = (event: AgentEvent) => {
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      };
      const file = `${DEMO_ROOT}/src/demo.ts`;

      push({ type: 'text_delta', data: { delta: '我把 demo 的返回值调整一下，并补一份用法说明。', step: 1, attempt: 1 } });
      await delay(200);
      push({
        type: 'tool_call_start',
        data: { toolCallId: 'mock-change-1', toolName: 'write_file', arguments: { path: file } },
      });
      await delay(200);
      push({
        type: 'tool_call_result',
        data: {
          toolCallId: 'mock-change-1',
          toolName: 'write_file',
          result: { success: true, content: '已写入 src/demo.ts' },
        },
      });
      await delay(200);
      push({
        type: 'text_delta',
        data: { delta: '\n改完了，可以在「查看变更」里逐文件审阅或回滚。', step: 1, attempt: 1 },
      });
      push({
        type: 'message_complete',
        data: { message: { role: 'assistant', content: '变更完成' }, step: 1, attempt: 1 },
      });

      if (aborted.get(streamId)) return;
      emit({
        streamId,
        kind: 'end',
        value: {
          status: 'completed',
          result: {
            status: 'completed',
            steps: 1,
            runId,
            filesChanged: true,
            changeSet: {
              snapshotId: 'mock-snapshot',
              files: CHANGE_RUN_DIFF.map((item) => item.path),
            },
          },
        },
      });
    })();
  };

  /** 泵送冲突剧本：读后被外部改过，写前校验中止并给出差异，本轮不产生变更集 */
  const pumpConflict = (streamId: string, runId: string) => {
    void (async () => {
      const push = (event: AgentEvent) => {
        if (aborted.get(streamId)) return;
        emit({ streamId, kind: 'next', value: event });
      };
      const file = `${DEMO_ROOT}/src/version.ts`;

      push({ type: 'text_delta', data: { delta: '我先读一下 version.ts，再把它改成 2。', step: 1, attempt: 1 } });
      await delay(200);
      push({
        type: 'tool_call_start',
        data: { toolCallId: 'mock-conflict-read', toolName: 'read_file', arguments: { path: file } },
      });
      await delay(200);
      push({
        type: 'tool_call_result',
        data: {
          toolCallId: 'mock-conflict-read',
          toolName: 'read_file',
          result: { success: true, content: 'export const version = 1;\n' },
        },
      });
      await delay(200);
      push({
        type: 'tool_call_start',
        data: { toolCallId: 'mock-conflict-write', toolName: 'write_file', arguments: { path: file } },
      });
      await delay(200);
      push({
        type: 'tool_call_result',
        data: {
          toolCallId: 'mock-conflict-write',
          toolName: 'write_file',
          result: { success: false, content: '', error: CONFLICT_MESSAGE },
        },
      });
      await delay(200);
      push({
        type: 'text_delta',
        data: {
          delta: '\n写入被拦下了：这个文件在我读取之后被你改过，我不会覆盖你的改动。需要我重新读取后再改吗？',
          step: 1,
          attempt: 1,
        },
      });
      push({
        type: 'message_complete',
        data: { message: { role: 'assistant', content: '写入因冲突中止' }, step: 1, attempt: 1 },
      });

      if (aborted.get(streamId)) return;
      emit({
        streamId,
        kind: 'end',
        value: { status: 'completed', result: { status: 'completed', steps: 1, runId, filesChanged: false } },
      });
    })();
  };

  return {
    onStream(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    async invoke(service, method, args): Promise<RpcResponse<unknown>> {
      try {
        // ---- 保留方法：取消 ----
        if (service === '__stream' && method === 'cancel') {
          const streamId = String(args[0]);
          if (aborted.get(streamId)) return { ok: true, data: null }; // 幂等
          aborted.set(streamId, true);
          emit({ streamId, kind: 'end', value: { status: 'aborted' } });
          return { ok: true, data: null };
        }

        // ---- config ----
        if (service === 'config' && method === 'get') {
          return { ok: true, data: structuredClone(configStore) };
        }
        if (service === 'config' && method === 'set') {
          configStore = args[0] as AppConfig;
          return { ok: true, data: null };
        }
        if (service === 'config' && method === 'getStatus') {
          // 浏览器 mock 没有系统安全存储，按真实降级路径展示提示
          return {
            ok: true,
            data: {
              encryptionAvailable: false,
              apiKeyStorage: 'plaintext',
              detail: 'mock 模式没有可用的系统安全存储，仅用于界面调试。',
            },
          };
        }
        if (service === 'config' && method === 'testConnection') {
          // 地址含 "invalid" 时模拟连接失败，便于验证表单内联错误分支
          if (configStore.api.baseUrl.includes('invalid')) {
            return { ok: true, data: { ok: false, error: 'mock：无法连接该地址' } };
          }
          return { ok: true, data: { ok: true } };
        }

        // ---- permissions：内存态规则，演示设置页三态选择 ----
        if (service === 'permissions' && method === 'get') {
          return { ok: true, data: structuredClone(permissionRules) };
        }
        if (service === 'permissions' && method === 'getTools') {
          return { ok: true, data: structuredClone(MOCK_PERMISSION_TOOLS) };
        }
        if (service === 'permissions' && method === 'set') {
          permissionRules = structuredClone(args[0] as PermissionRules);
          return { ok: true, data: null };
        }

        // ---- chat.getSession ----
        if (service === 'chat' && method === 'getSession') {
          return {
            ok: true,
            data: {
              sessionId: activeSessionId,
              status: 'idle',
              scope: { workspace: DEMO_ROOT, configSnapshot: { model: 'mock' } },
              mode: mockMode,
              todos: structuredClone(mockTodos),
            },
          };
        }

        // ---- chat.setMode：mock 直接改模块态（真实链路由内核校验 idle） ----
        if (service === 'chat' && method === 'setMode') {
          mockMode = args[0] as AgentMode;
          return {
            ok: true,
            data: {
              sessionId: activeSessionId,
              status: 'idle',
              scope: { workspace: DEMO_ROOT, configSnapshot: { model: 'mock' } },
              mode: mockMode,
              todos: structuredClone(mockTodos),
            },
          };
        }

        // ---- chat.recover：浏览器 mock 无孤儿轮次，直接回会话信息 ----
        if (service === 'chat' && method === 'recover') {
          return {
            ok: true,
            data: {
              sessionId: activeSessionId,
              status: 'idle',
              scope: { workspace: DEMO_ROOT, configSnapshot: { model: 'mock' } },
              mode: mockMode,
              todos: structuredClone(mockTodos),
            },
          };
        }

        // ---- chat.listSessions ----
        if (service === 'chat' && method === 'listSessions') {
          return {
            ok: true,
            data: {
              sessions: structuredClone(mockSessions),
              activeSessionId,
              // 常驻一条假失败，便于在浏览器里验证提示链路
              recoveryFailure: {
                sessionId: 'mock-session-broken',
                message: 'mock：模拟上次启动恢复失败（会话文件损坏）',
              },
            },
          };
        }

        // ---- chat.getTranscript ----
        if (service === 'chat' && method === 'getTranscript') {
          const sessionId = String(args[0]);
          const session = mockSessions.find((item) => item.sessionId === sessionId);
          return {
            ok: true,
            data: {
              sessionId,
              status: session?.status ?? 'closed',
              messages: structuredClone(mockTranscripts[sessionId] ?? []),
            },
          };
        }

        // ---- chat.createSession ----
        if (service === 'chat' && method === 'createSession') {
          const now = Date.now();
          const sessionId = `mock-session-${++sessionSeq}`;
          activeSessionId = sessionId;
          mockSessions.unshift({
            sessionId,
            status: 'idle',
            workspace: DEMO_ROOT,
            model: 'mock',
            createdAt: now,
            updatedAt: now,
            runCount: 0,
          });
          mockTranscripts[sessionId] = [];
          return {
            ok: true,
            data: {
              sessionId,
              status: 'idle',
              scope: { workspace: DEMO_ROOT, configSnapshot: { model: 'mock' } },
            },
          };
        }

        // ---- chat.getVerificationSetup ----
        if (service === 'chat' && method === 'getVerificationSetup') {
          return {
            ok: true,
            data: mockVerification
              ? {
                  status: 'configured',
                  current: mockVerification,
                  suggestions: [],
                  workspace: DEMO_ROOT,
                }
              : {
                  status: 'suggested',
                  suggestions: structuredClone(MOCK_VERIFICATION_SUGGESTIONS),
                  workspace: DEMO_ROOT,
                },
          };
        }

        // ---- chat.confirmVerification ----
        if (service === 'chat' && method === 'confirmVerification') {
          const command = String(args[0] ?? '').trim();
          if (!command) {
            return {
              ok: false,
              error: { code: 'RPC_HANDLER_ERROR', message: '验证命令不能为空' },
            };
          }
          mockVerification = {
            version: 1,
            command,
            source: (args[1] as VerificationConfig['source'] | undefined) ?? 'manual',
            confirmedAt: Date.now(),
          };
          return { ok: true, data: { ...mockVerification } };
        }

        // ---- chat.getRunDiff ----
        if (service === 'chat' && method === 'getRunDiff') {
          return {
            ok: true,
            data: {
              sessionId: String(args[0] ?? ''),
              runId: String(args[1] ?? ''),
              files: structuredClone(mockRunDiffs),
            },
          };
        }

        // ---- chat.getRunTrace ----
        if (service === 'chat' && method === 'getRunTrace') {
          const runId = String(args[1] ?? '');
          const now = Date.now();
          return {
            ok: true,
            data: {
              sessionId: String(args[0] ?? ''),
              runId,
              status: runId.includes('crashed') ? 'crashed' : 'complete',
              entries: [
                { type: 'run_start', at: now - 1200, index: 1 },
                { type: 'step', at: now - 1100, step: 1, attempt: 1, textChars: 42, toolCalls: 1 },
                { type: 'tool_start', at: now - 1000, toolCallId: 'mock-tool-1', toolName: 'write_file' },
                { type: 'tool_end', at: now - 800, toolCallId: 'mock-tool-1', toolName: 'write_file', ok: true, chars: 12, durationMs: 200 },
                { type: 'step', at: now - 600, step: 2, attempt: 1, textChars: 18, toolCalls: 0 },
                { type: 'end', at: now - 400, status: 'completed', steps: 2, durationMs: 800 },
              ],
            },
          };
        }

        // ---- chat.rollbackRun ----
        if (service === 'chat' && method === 'rollbackRun') {
          const requested = (args[2] as string[] | undefined) ?? [];
          // 缺省或空数组表示全部，与真实契约一致
          const targets = requested.length > 0 ? requested : mockRunDiffs.map((file) => file.path);
          // 回滚后文件已还原：差异列表随之收缩，面板刷新即可看到剩余或「无变更」
          mockRunDiffs = mockRunDiffs.filter((file) => !targets.includes(file.path));
          return {
            ok: true,
            data: {
              sessionId: String(args[0] ?? ''),
              runId: String(args[1] ?? ''),
              files: targets.map((path) => ({ path, status: 'restored' })),
            },
          };
        }

        // ---- chat.confirmTool ----
        if (service === 'chat' && method === 'confirmTool') {
          const ok = args[1] as boolean;
          pendingConfirm?.resolve(ok);
          pendingConfirm = null;
          return { ok: true, data: null };
        }

        // ---- chat.answerUserInput ----
        if (service === 'chat' && method === 'answerUserInput') {
          pendingAsk?.resolve(args[1] as UserInputResponse);
          pendingAsk = null;
          return { ok: true, data: null };
        }

        // ---- file ----
        if (service === 'file' && method === 'openFolderDialog') {
          return { ok: true, data: DEMO_ROOT };
        }
        if (service === 'file' && method === 'getFileTree') {
          // 深拷贝：避免 UI 侧对返回值的修改污染 mock 常量
          return { ok: true, data: structuredClone(FAKE_TREE) };
        }
        if (service === 'file' && method === 'readFile') {
          const filePath = String(args[0]);
          return {
            ok: true,
            data:
              FAKE_CONTENT[filePath] ??
              `// mock 模式：未内置该文件的假内容\n// ${filePath}\n`,
          };
        }

        // ---- chat.send：流式方法 ----
        if (service === 'chat' && method === 'send') {
          const userMessage = String(args[0]);
          const streamId = crypto.randomUUID();
          const runId = `mock-run-${++runSeq}`;
          aborted.set(streamId, false);

          const wantFail = userMessage.trim().startsWith('/fail');
          const wantTool = userMessage.trim().startsWith('/tool');
          const wantAsk = userMessage.trim().startsWith('/ask');
          const wantVerifyPass = userMessage.trim().startsWith('/verify-pass');
          const wantVerifyFail = userMessage.trim().startsWith('/verify-fail');
          const wantChange = userMessage.trim().startsWith('/change');
          const wantConflict = userMessage.trim().startsWith('/conflict');
          const wantDanger = userMessage.trim().startsWith('/danger');

          // 每轮开始重置演示差异：上一轮回滚/审阅的结果不应污染新的一轮
          mockRunDiffs = structuredClone(wantChange ? CHANGE_RUN_DIFF : DEFAULT_RUN_DIFF);

          if (wantConflict) {
            pumpConflict(streamId, runId);
          } else if (wantChange) {
            pumpChange(streamId, runId);
          } else if (wantDanger) {
            const decision = makeConfirmDecision();
            pendingConfirm = decision;
            pumpDanger(streamId, decision, runId);
          } else if (wantAsk) {
            const decision = makeAskDecision();
            pendingAsk = decision;
            pumpAskUser(streamId, decision, runId);
          } else if (wantVerifyPass || wantVerifyFail) {
            pumpVerification(streamId, wantVerifyPass, runId);
          } else if (wantTool) {
            const decision = makeConfirmDecision();
            pendingConfirm = decision;
            pumpToolConfirm(streamId, decision, runId);
          } else {
            pumpScript(streamId, buildFakeEvents(userMessage), 120, wantFail
              ? {
                  status: 'completed',
                  result: {
                    status: 'llmFailed',
                    message: 'mock：模拟上游错误（发送 /fail 触发）',
                    runId,
                  },
                }
              : { status: 'completed', result: { status: 'completed', steps: 1, runId } });
          }

          return { ok: true, data: { __stream: streamId } };
        }

        return {
          ok: false,
          error: {
            code: 'RPC_METHOD_NOT_FOUND',
            message: `mock 未实现 ${service}.${method}`,
          },
        };
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'RPC_HANDLER_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
  };
}
