/**
 * Session Run 编排测试
 *
 * 覆盖事件盖戳、写前 header、轮次记账与终局落盘。
 */

import { describe, it, expect } from 'vitest';
import { FakeProvider, collect, createHarness } from '../../../testkit/session.js';
import { LLMEventType } from '../../llm/LLMProvider.js';

describe('Session Run 编排', () => {
  it('每条事件携带 sessionId 与 runId，且不改变事件结构', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(async function* () {
      yield { type: LLMEventType.TextDelta, data: { delta: '你好' } };
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '你好' }, step: 1 },
      };
    }));

    const { events, result } = await collect(session.startRun('hi'));
    expect(result.outcome).toEqual({ status: 'completed', steps: 1 });
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.sessionId).toBe(session.id);
      expect(event.runId).toBe(result.runId);
    }
    // 内部结构未被包装：data 仍是原始形状
    expect(events[0]).toMatchObject({ type: LLMEventType.TextDelta, data: { delta: '你好' } });
  });

  it('Run 开始前先落 header：首个事件到达时 store 已有未终局轮次', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(async function* () {
      yield { type: LLMEventType.TextDelta, data: { delta: 'x' } };
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: 'x' }, step: 1 },
      };
    }));

    const gen = session.startRun('第一轮');
    await gen.next();

    const mid = await h.store.load(session.id);
    expect(mid.runs).toHaveLength(1);
    expect(mid.runs[0].index).toBe(1);
    expect(mid.runs[0].input).toBe('第一轮');
    // 尚未终局：按契约呈现为 interrupted
    expect(mid.runs[0].outcome).toEqual({ status: 'interrupted' });

    await collect(gen);
    const done = await h.store.load(session.id);
    expect(done.runs[0].outcome).toEqual({ status: 'completed', steps: 1 });
  });

  it('轮次记账只包含本轮新增消息，两轮不串账', async () => {
    const h = createHarness();
    const session = await h.create();
    let run = 0;
    h.useProvider(session, new FakeProvider(async function* (callIndex) {
      run = callIndex;
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: `回答${callIndex}` }, step: 1 },
      };
    }));

    await collect(session.startRun('问题一'));
    await collect(session.startRun('问题二'));
    expect(run).toBe(1);

    const loaded = await h.store.load(session.id);
    expect(loaded.runs).toHaveLength(2);
    expect(loaded.runs[0].index).toBe(1);
    expect(loaded.runs[1].index).toBe(2);
    expect(loaded.runs[0].messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(loaded.runs[0].messages[0].content).toBe('问题一');
    expect(loaded.runs[1].messages[0].content).toBe('问题二');
    // 第二轮不包含第一轮消息
    expect(loaded.runs[1].messages).toHaveLength(2);
    expect(loaded.meta.runCount).toBe(2);
  });

  it('每轮 runId 独立，输入与终局完整落盘', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(async function* () {
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '完成' }, step: 1 },
      };
    }));

    h.time.current = 1100;
    const first = await collect(session.startRun('A'));
    h.time.current = 1200;
    const second = await collect(session.startRun('B'));

    expect(first.result.runId).not.toBe(second.result.runId);

    const loaded = await h.store.load(session.id);
    expect(loaded.runs[0]).toMatchObject({
      runId: first.result.runId,
      input: 'A',
      startedAt: 1100,
      outcome: { status: 'completed', steps: 1 },
    });
    expect(loaded.runs[1]).toMatchObject({ runId: second.result.runId, input: 'B', startedAt: 1200 });
    expect(loaded.runs[0].endedAt).toBeGreaterThanOrEqual(loaded.runs[0].startedAt);
  });

  it('LLM 失败只影响该轮，Session 保持 idle 且可继续', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(async function* (callIndex) {
      if (callIndex === 0) {
        yield { type: LLMEventType.TextDelta, data: { delta: '残' } };
        yield {
          type: LLMEventType.Error,
          data: { message: 'API 错误 (401)', kind: 'auth' },
        };
        return;
      }
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '恢复正常' }, step: 1 },
      };
    }));

    const failed = await collect(session.startRun('第一轮'));
    expect(failed.result.outcome).toMatchObject({
      status: 'llmFailed',
      message: 'API 错误 (401)',
      kind: 'auth',
      retryable: false,
      attempts: 1,
    });
    expect(session.currentStatus).toBe('idle');

    const ok = await collect(session.startRun('第二轮'));
    expect(ok.result.outcome).toEqual({ status: 'completed', steps: 1 });

    const loaded = await h.store.load(session.id);
    // 落盘往返不丢字段：直接与内存终局整体比对
    expect(loaded.runs[0].outcome).toEqual(failed.result.outcome);
    expect(loaded.runs[1].outcome).toEqual(ok.result.outcome);
  });
});
