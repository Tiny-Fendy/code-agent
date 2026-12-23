/**
 * 会话模式对工具可见性、系统提示词的影响
 *
 * 关注三件事：
 * 1. plan 模式下写工具从 LLM 工具清单消失（不是靠提示词劝阻）
 * 2. 切换模式后清单与提示词同步变化，且上下文不丢
 * 3. 模式与权限叠加时取交集（权限 allow 不能突破 plan）
 */

import { describe, expect, it } from 'vitest';
import { Agent } from '../Agent.js';
import {
  LLMProvider,
  LLMEventType,
  type ChatCompletionParams,
  type LLMRequest,
} from '../../llm/LLMProvider.js';
import type { ToolPolicy } from '../../tools/policy.js';
import type { AgentMode } from '../../tools/toolProfiles.js';

/** 记录请求的假 Provider：只回一段文本并完成 */
class RecordingProvider extends LLMProvider {
  readonly calls: ChatCompletionParams[] = [];

  constructor() {
    super('fake', 'http://fake');
  }

  chat(params: ChatCompletionParams): LLMRequest {
    this.calls.push(params);
    return {
      events: (async function* () {
        yield { type: LLMEventType.TextDelta, data: { delta: 'ok' } };
        yield {
          type: LLMEventType.MessageComplete,
          data: { message: { role: 'assistant' as const, content: 'ok' } },
        };
      })(),
      abort: () => {},
    };
  }
}

function createAgent(options?: { mode?: AgentMode; policy?: ToolPolicy }): {
  agent: Agent;
  provider: RecordingProvider;
} {
  const agent = new Agent(
    { apiKey: 'fake', baseUrl: 'http://fake', model: 'fake', maxSteps: 1 },
    process.cwd(),
    {
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.policy ? { toolPolicy: options.policy } : {}),
    },
  );
  const provider = new RecordingProvider();
  // Agent 未提供 Provider 注入点，测试直接替换私有字段
  (agent as unknown as { llm: LLMProvider }).llm = provider;
  return { agent, provider };
}

async function drain(agent: Agent): Promise<void> {
  for await (const _event of agent.run('hi')) {
    // 只关心请求里的工具清单与提示词
  }
}

/** 第 N 次请求可见的工具名 */
function toolNamesAt(provider: RecordingProvider, index = 0): string[] {
  return (provider.calls[index]?.tools ?? []).map((tool) => tool.name);
}

function systemPromptAt(provider: RecordingProvider, index = 0): string {
  const messages = provider.calls[index]?.messages ?? [];
  return messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n');
}

describe('Agent 会话模式', () => {
  it('plan 模式下写工具与 run_command 都不可见，只读工具保留', async () => {
    const { agent, provider } = createAgent({ mode: 'plan' });

    await drain(agent);

    const names = toolNamesAt(provider);
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('edit_file');
    expect(names).not.toContain('run_command');
    expect(names).toContain('read_file');
    expect(names).toContain('finish');
    expect(names).toContain('ask_user');
    // todo_write 只改会话清单、不碰工作区，plan 阶段同样可用
    expect(names).toContain('todo_write');
  });

  it('build 模式（缺省）可见全部工具', async () => {
    const { agent, provider } = createAgent();

    await drain(agent);

    expect(toolNamesAt(provider)).toEqual(
      expect.arrayContaining(['write_file', 'edit_file', 'run_command', 'read_file']),
    );
  });

  it('切到 plan 后下一次请求的清单与提示词同时收窄，切回 build 全部恢复', async () => {
    const { agent, provider } = createAgent();

    await drain(agent);
    expect(toolNamesAt(provider, 0)).toContain('write_file');
    expect(systemPromptAt(provider, 0)).not.toContain('Plan（规划）模式');

    agent.setMode('plan');
    await drain(agent);
    expect(toolNamesAt(provider, 1)).not.toContain('write_file');
    expect(systemPromptAt(provider, 1)).toContain('Plan（规划）模式');
    // 系统提示词只保留一条，切换不累积
    expect(
      (provider.calls[1]?.messages ?? []).filter((message) => message.role === 'system'),
    ).toHaveLength(1);

    agent.setMode('build');
    await drain(agent);
    expect(toolNamesAt(provider, 2)).toContain('write_file');
    expect(systemPromptAt(provider, 2)).not.toContain('Plan（规划）模式');
  });

  it('切模式不丢上下文：历史消息仍在请求里', async () => {
    const { agent, provider } = createAgent();

    await drain(agent);
    agent.setMode('plan');
    await drain(agent);

    const contents = (provider.calls[1]?.messages ?? []).map((message) => message.content);
    expect(contents).toContain('hi');
  });

  it('模式与权限取交集：权限允许的写工具在 plan 下依然不可见', async () => {
    const { agent } = createAgent({
      mode: 'plan',
      policy: { decide: () => 'allow' },
    });

    const names = visibleTools(agent);
    expect(names).not.toContain('write_file');
    expect(names).toContain('read_file');
  });

  it('权限 deny 在 build 下同样生效（交集不是并集）', async () => {
    const { agent } = createAgent({
      mode: 'build',
      policy: { decide: (tool) => (tool.name === 'run_command' ? 'deny' : 'ask') },
    });

    const names = visibleTools(agent);
    expect(names).not.toContain('run_command');
    expect(names).toContain('write_file');
  });
});

/** 读取 Agent 内部 ToolManager 的当前可见工具名（可见性判定的直接结果） */
function visibleTools(agent: Agent): string[] {
  const internal = agent as unknown as { toolManager: { getToolNames(): string[] } };
  return internal.toolManager.getToolNames();
}
