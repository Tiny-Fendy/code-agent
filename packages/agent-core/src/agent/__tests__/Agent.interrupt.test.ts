/**
 * 中断三分类（第四期）
 *
 * 1) 流式中：partial text 固化并标记 interrupted
 * 2) 已声明未执行：补齐「任务已中断，工具未执行」
 * 3) 执行中：与 abort 竞速，回流「执行被中断（可能已产生副作用）」
 */

import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { Agent } from '../Agent.js';
import type { AgentEvent } from '../../types.js';
import { LLMProvider, LLMEventType, type LLMRequest } from '../../llm/LLMProvider.js';
import { FakeProvider, collectEvents, makeConfig, runCommandScript } from '../../../testkit/session.js';

const INTERRUPTED_MARKER = '（输出被用户中断）';

/** 手动放行的流式 Provider：abort 时释放挂起，模拟真实请求断流 */
class ManualProvider extends LLMProvider {
  private release!: () => void;

  constructor() {
    super('fake-key', 'http://fake');
  }

  chat(): LLMRequest {
    const gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
    async function* events() {
      yield { type: LLMEventType.TextDelta, data: { delta: '部分输出' } };
      await gate;
      yield { type: LLMEventType.TextDelta, data: { delta: '中断后的内容不应出现' } };
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '完整回复' }, step: 1 },
      };
    }
    return { events: events(), abort: () => this.release() };
  }
}

function makeAgent(options?: ConstructorParameters<typeof Agent>[2]) {
  return new Agent(makeConfig(), tmpdir(), options);
}

function inject(agent: Agent, provider: LLMProvider) {
  (agent as unknown as { llm: LLMProvider }).llm = provider;
}

describe('中断三分类', () => {
  it('流式中断：固化部分输出并写入 interrupted 标记', async () => {
    const agent = makeAgent();
    inject(agent, new ManualProvider());

    const gen = agent.run('开始');
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect((first.value as AgentEvent).type).toBe('text_delta');

    agent.abort();
    const { events, result } = await collectEvents(gen);

    expect(result).toEqual({ status: 'aborted' });
    const deltas = events
      .filter((event): event is Extract<AgentEvent, { type: 'text_delta' }> => event.type === 'text_delta')
      .map((event) => event.data.delta);
    expect(deltas.join('')).toContain(INTERRUPTED_MARKER);

    const history = agent.getHistory();
    const assistant = [...history].reverse().find((message) => message.role === 'assistant');
    expect(assistant).toMatchObject({ interrupted: true });
    expect(assistant?.content).toContain('部分输出');
    expect(assistant?.content).toContain(INTERRUPTED_MARKER);
    expect(assistant?.content).not.toContain('中断后的内容不应出现');
  });

  it('已声明未执行：确认挂起时中断，回填未执行结果', async () => {
    const agent = makeAgent({
      // 永不决议，模拟 UI 尚未点击确认
      onConfirm: () => new Promise<boolean>(() => {}),
    });
    inject(agent, new FakeProvider(runCommandScript('tc-never')));

    const gen = agent.run('执行');
    let next = await gen.next();
    while (!next.done && (next.value as AgentEvent).type !== 'tool_call_confirm') {
      next = await gen.next();
    }
    expect((next.value as AgentEvent).type).toBe('tool_call_confirm');

    agent.abort();
    const { events, result } = await collectEvents(gen);

    expect(result).toEqual({ status: 'aborted' });
    const toolResults = events
      .filter((event): event is Extract<AgentEvent, { type: 'tool_call_result' }> => event.type === 'tool_call_result')
      .map((event) => event.data.result);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].error).toContain('任务已中断，工具未执行');

    const toolMessage = agent.getHistory().find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('任务已中断，工具未执行');
  });

  it('执行中：工具自行收口，回流 interrupted 结果', async () => {
    const agent = makeAgent({ onConfirm: async () => true });
    inject(
      agent,
      new FakeProvider(async function* (): AsyncGenerator<import('../../llm/LLMProvider.js').LLMEvent> {
        yield {
          type: LLMEventType.MessageComplete,
          data: {
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'tc-running', name: 'run_command', arguments: { command: 'sleep 0.3' } },
              ],
            },
            step: 1,
          },
        };
      }),
    );

    const gen = agent.run('执行长命令');
    let next = await gen.next();
    while (!next.done && (next.value as AgentEvent).type !== 'tool_call_start') {
      next = await gen.next();
    }
    expect((next.value as AgentEvent).type).toBe('tool_call_start');

    agent.abort();
    const { events, result } = await collectEvents(gen);

    expect(result).toEqual({ status: 'aborted' });
    const toolResults = events
      .filter((event): event is Extract<AgentEvent, { type: 'tool_call_result' }> => event.type === 'tool_call_result')
      .map((event) => event.data.result);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ interrupted: true });
    // run_command 为 abortMode=self：由工具自身给出中断文案，不再套用通用「可能已产生副作用」提示
    expect(toolResults[0].error).toContain('中断');
    expect(toolResults[0].success).toBe(false);

    const toolMessage = agent.getHistory().find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('中断');
  });
});
