/**
 * LLM 错误九分类与自动重试（第四期）
 *
 * 断言：自动重试次数、退避序列、llm_retry 可见性、最终 llmFailed 的贯通字段。
 */

import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../types.js';
import { LLMCaller } from './LLMCaller.js';
import { Agent } from './Agent.js';
import { ContextManager } from '../context/ContextManager.js';
import { ToolManager } from '../tools/ToolManager.js';
import { LLMEventType, type LLMEvent } from '../llm/LLMProvider.js';
import { NullLogger } from '../logging/NullLogger.js';
import { FakeProvider, collectEvents, makeConfig } from '../../testkit/session.js';

function errorTurn(data: Record<string, unknown>): () => AsyncGenerator<LLMEvent> {
  return async function* () {
    yield { type: LLMEventType.Error, data };
  };
}

function makeAgent(provider: FakeProvider, hooks?: { sleep?: (ms: number) => Promise<void>; random?: () => number }) {
  const agent = new Agent(makeConfig(), '/tmp/retry-project', {
    logger: new NullLogger(),
    retry: hooks,
  });
  (agent as unknown as { llm: FakeProvider }).llm = provider;
  return agent;
}

describe('LLM 自动重试', () => {
  it('rate_limit 按 1s/2s/4s 退避重试三次后以 llmFailed 收口', async () => {
    const provider = new FakeProvider(
      errorTurn({ message: '[http] 429 Too Many Requests', kind: 'rate_limit' }),
    );
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
    const agent = makeAgent(provider, { sleep, random: () => 0 });

    const { events, result } = await collectEvents(agent.run('hi'));

    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000, 2000, 4000]);
    const retries = events.filter((event): event is Extract<AgentEvent, { type: 'llm_retry' }> => event.type === 'llm_retry');
    expect(retries.map((event) => event.data)).toEqual([
      { kind: 'rate_limit', attempt: 1, maxAttempts: 3, delayMs: 1000, message: '[http] 429 Too Many Requests' },
      { kind: 'rate_limit', attempt: 2, maxAttempts: 3, delayMs: 2000, message: '[http] 429 Too Many Requests' },
      { kind: 'rate_limit', attempt: 3, maxAttempts: 3, delayMs: 4000, message: '[http] 429 Too Many Requests' },
    ]);
    expect(result).toMatchObject({
      status: 'llmFailed',
      kind: 'rate_limit',
      retryable: true,
      attempts: 4,
    });
    expect(provider.calls).toHaveLength(4);
  });

  it('auth 不自动重试，直接以 retryable=false 收口', async () => {
    const provider = new FakeProvider(
      errorTurn({ message: '[http] 401 Unauthorized', kind: 'auth', retryable: false, hint: '请检查 API Key' }),
    );
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
    const agent = makeAgent(provider, { sleep });

    const { events, result } = await collectEvents(agent.run('hi'));

    expect(events.filter((event) => event.type === 'llm_retry')).toHaveLength(0);
    expect(sleep).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'llmFailed',
      message: '[http] 401 Unauthorized',
      kind: 'auth',
      retryable: false,
      attempts: 1,
      hint: '请检查 API Key',
    });
  });

  it('stream_broken 立即重试一次，成功后正常完成', async () => {
    const provider = new FakeProvider(async function* (callIndex: number): AsyncGenerator<LLMEvent> {
      if (callIndex === 0) {
        yield { type: LLMEventType.Error, data: { message: '流断裂', kind: 'stream_broken' } };
        return;
      }
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '重试成功' }, step: 1 },
      };
    });
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
    const agent = makeAgent(provider, { sleep, random: () => 0 });

    const { events, result } = await collectEvents(agent.run('hi'));

    const retries = events.filter(
      (event): event is Extract<AgentEvent, { type: 'llm_retry' }> => event.type === 'llm_retry',
    );
    expect(retries).toHaveLength(1);
    expect(retries[0].data).toMatchObject({ kind: 'stream_broken', attempt: 1, maxAttempts: 1, delayMs: 0 });
    expect(sleep).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'completed', steps: 1 });
  });

  it('provider 明确标注不可重试的 network 错误不自动重试', async () => {
    const provider = new FakeProvider(
      errorTurn({ message: '[timeout] 总时长超限', kind: 'network', retryable: false }),
    );
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
    const agent = makeAgent(provider, { sleep });

    const { events, result } = await collectEvents(agent.run('hi'));

    expect(events.filter((event) => event.type === 'llm_retry')).toHaveLength(0);
    expect(sleep).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'llmFailed', kind: 'network', attempts: 1, retryable: true });
  });
});

describe('context_limit 压缩后重试', () => {
  it('首次超限触发一次强制压缩并重试，成功后完成', async () => {
    const contextManager = new ContextManager();
    contextManager.addMessage({ role: 'user', content: '长会话' });
    const provider = new FakeProvider(async function* (callIndex: number): AsyncGenerator<LLMEvent> {
      if (callIndex === 0) {
        yield {
          type: LLMEventType.Error,
          data: { message: '[http] context length exceeded', kind: 'context_limit' },
        };
        return;
      }
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '压缩后回答' }, step: 1 },
      };
    });
    let compactCalls = 0;

    const caller = new LLMCaller({
      getProvider: () => provider,
      getConfig: () => makeConfig(),
      contextManager,
      toolManager: new ToolManager('/tmp/retry-project'),
      logger: new NullLogger(),
      isAborted: () => false,
      getSignal: () => undefined,
      setCurrentRequest: () => {},
      forceCompact: async function* (): AsyncGenerator<AgentEvent, boolean> {
        compactCalls++;
        return true;
      },
      retry: { sleep: async () => {}, random: () => 0 },
    });

    const { events, result } = await collectEvents(caller.call());

    expect(compactCalls).toBe(1);
    expect(result).toMatchObject({ message: { content: '压缩后回答' }, attempts: 2 });
    expect(
      events.some((event) => event.type === 'llm_retry' && event.data.kind === 'context_limit'),
    ).toBe(true);
  });
});
