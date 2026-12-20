/**
 * 权限策略对工具可见性的影响：deny 工具不出现在 LLM 工具清单中
 */

import { describe, expect, it } from 'vitest';
import { Agent } from '../Agent.js';
import { LLMProvider, LLMEventType, type ChatCompletionParams, type LLMRequest } from '../../llm/LLMProvider.js';
import type { ToolPolicy } from '../../tools/policy.js';

/** 记录请求参数的假 Provider：只回一段文本并完成 */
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

function createAgent(policy?: ToolPolicy): {
  agent: Agent;
  provider: RecordingProvider;
} {
  const agent = new Agent(
    { apiKey: 'fake', baseUrl: 'http://fake', model: 'fake', maxSteps: 1 },
    process.cwd(),
    { toolPolicy: policy },
  );
  const provider = new RecordingProvider();
  // Agent 未提供 Provider 注入点，测试直接替换私有字段
  (agent as unknown as { llm: LLMProvider }).llm = provider;
  return { agent, provider };
}

async function drain(agent: Agent): Promise<void> {
  for await (const _event of agent.run('hi')) {
    // 事件内容与本测试无关，只关心请求里的工具清单
  }
}

function toolNames(provider: RecordingProvider): string[] {
  return (provider.calls[0]?.tools ?? []).map((tool) => tool.name);
}

describe('Agent 权限策略可见性', () => {
  it('deny 的工具不进入 LLM 工具清单，其余工具照常可见', async () => {
    const { agent, provider } = createAgent({
      decide: (tool) => (tool.name === 'run_command' ? 'deny' : 'ask'),
    });

    await drain(agent);

    const names = toolNames(provider);
    expect(names).not.toContain('run_command');
    expect(names).toContain('read_file');
    expect(names).toContain('finish');
  });

  it('allow 不影响可见性，只跳过确认', async () => {
    const { agent, provider } = createAgent({
      decide: (tool) => (tool.name === 'run_command' ? 'allow' : 'ask'),
    });

    await drain(agent);

    expect(toolNames(provider)).toContain('run_command');
  });

  it('策略抛异常的工具按 deny 处理（fail-closed）', async () => {
    const { agent, provider } = createAgent({
      decide: (tool) => {
        if (tool.name === 'write_file') throw new Error('policy down');
        return 'ask';
      },
    });

    await drain(agent);

    const names = toolNames(provider);
    expect(names).not.toContain('write_file');
    expect(names).toContain('read_file');
  });
});
