/**
 * Agent 会话扩展钩子测试
 *
 * 覆盖 011-session-kernel 对 Agent 的最小扩展：
 * - 确认端口 fail closed（缺失即拒绝）
 * - initialMessages 恢复注入
 * - onMessage 消息观察者
 * - onSummary 压缩摘要观察者
 */

import { describe, it, expect, vi } from 'vitest';
import { Agent } from './Agent.js';
import { LLMProvider, type ChatCompletionParams, type LLMEvent, type LLMRequest, LLMEventType } from '../llm/LLMProvider.js';
import type { AgentEvent, ChatMessage, SendResult } from '@code-agent/contracts';

class FakeProvider extends LLMProvider {
  readonly calls: ChatCompletionParams[] = [];
  constructor(private readonly script: (callIndex: number) => AsyncGenerator<LLMEvent>) {
    super('fake-key', 'http://fake');
  }
  chat(params: ChatCompletionParams): LLMRequest {
    this.calls.push(params);
    return { events: this.script(this.calls.length - 1), abort: () => {} };
  }
}

function textScript(content: string) {
  return async function* (): AsyncGenerator<LLMEvent> {
    yield { type: LLMEventType.TextDelta, data: { delta: content } };
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content }, step: 1 },
    };
  };
}

async function collect(gen: AsyncGenerator<AgentEvent, SendResult>) {
  const events: AgentEvent[] = [];
  let r = await gen.next();
  while (!r.done) {
    events.push(r.value);
    r = await gen.next();
  }
  return { events, result: r.value };
}

describe('确认端口 fail closed', () => {
  it('未注入 onConfirm 时，高危工具被拒绝且不执行', async () => {
    const agent = new Agent(
      { apiKey: 'fake', baseUrl: 'http://fake', model: 'fake' },
      process.cwd(),
    );
    (agent as unknown as { llm: LLMProvider }).llm = new FakeProvider(async function* (callIndex) {
      if (callIndex > 0) {
        yield {
          type: LLMEventType.MessageComplete,
          data: { message: { role: 'assistant', content: '已拒绝，继续' }, step: 1 },
        };
        return;
      }
      yield {
        type: LLMEventType.MessageComplete,
        data: {
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'tc-cmd', name: 'run_command', arguments: { command: 'echo hi' } }],
          },
          step: 1,
        },
      };
    });

    const { events } = await collect(agent.run('执行命令'));
    // 拒绝后模型收到拒绝结果，继续走一轮并给出文本，因此末尾还有一次 message_complete
    expect(events.map((e) => e.type)).toEqual([
      'message_complete',
      'tool_call_confirm',
      'tool_call_result',
      'message_complete',
    ]);
    // 被拒绝的工具绝不进入执行阶段
    expect(events.some((e) => e.type === 'tool_call_start')).toBe(false);
    const resultEvent = events.find((e) => e.type === 'tool_call_result');
    expect(resultEvent?.type === 'tool_call_result' && resultEvent.data.result).toMatchObject({
      success: false,
      error: '用户拒绝了本次工具调用',
    });
    // 历史中补回对应的 tool 消息，协议闭环
    const toolMessages = agent.getHistory().filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].toolCallId).toBe('tc-cmd');
  });
});

describe('initialMessages 恢复', () => {
  it('历史在 system 之后逐条注入', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '之前的问题' },
      { role: 'assistant', content: '之前的回答' },
    ];
    const agent = new Agent(
      { apiKey: 'fake', baseUrl: 'http://fake', model: 'fake', systemPrompt: '系统提示' },
      process.cwd(),
      { initialMessages: history },
    );

    const messages = agent.getHistory();
    expect(messages[0]).toEqual({ role: 'system', content: '系统提示' });
    expect(messages[1]).toEqual(history[0]);
    expect(messages[2]).toEqual(history[1]);
  });
});

describe('onMessage 观察者', () => {
  it('按追加顺序收到 user 与 assistant 消息', async () => {
    const seen: ChatMessage[] = [];
    const agent = new Agent(
      { apiKey: 'fake', baseUrl: 'http://fake', model: 'fake' },
      process.cwd(),
      { onMessage: (m) => seen.push(m) },
    );
    (agent as unknown as { llm: LLMProvider }).llm = new FakeProvider(textScript('你好'));

    await collect(agent.run('hi'));
    expect(seen.map((m) => m.role)).toEqual(['system', 'user', 'assistant']);
    expect(seen[1]).toEqual({ role: 'user', content: 'hi' });
    expect(seen[2]).toEqual({ role: 'assistant', content: '你好' });
  });
});

describe('onSummary 观察者', () => {
  it('上下文压缩后收到摘要文本', async () => {
    const summaries: string[] = [];
    const history: ChatMessage[] = [];
    for (let i = 0; i < 6; i++) {
      history.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'x'.repeat(200) });
    }

    const agent = new Agent(
      {
        apiKey: 'fake',
        baseUrl: 'http://fake',
        model: 'fake',
        systemPrompt: '助手',
        contextTokens: 200,
      },
      process.cwd(),
      {
        initialMessages: history,
        onSummary: (summary) => summaries.push(summary),
      },
    );
    (agent as unknown as { llm: LLMProvider }).llm = new FakeProvider(async function* (callIndex) {
      if (callIndex === 0) {
        // 第一次调用是压缩摘要请求
        yield { type: LLMEventType.TextDelta, data: { delta: '压缩后的摘要' } };
      } else {
        yield {
          type: LLMEventType.MessageComplete,
          data: { message: { role: 'assistant', content: '完成' }, step: 1 },
        };
      }
    });

    await collect(agent.run('hi'));
    expect(summaries).toEqual(['压缩后的摘要']);
  });
});
