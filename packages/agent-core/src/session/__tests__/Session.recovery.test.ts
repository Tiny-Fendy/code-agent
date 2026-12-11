/**
 * Session 摘要与恢复测试
 *
 * 恢复方式：流水 + 摘要重放。
 *   system prompt（由 Agent 重新生成）
 *   → 最后一条摘要
 *   → 覆盖边界之后的各 Run 消息
 */

import { describe, it, expect } from 'vitest';
import { FakeProvider, collect, createHarness, makeConfig, makeScope, textScript } from '../../../testkit/session.js';
import { Session } from '../Session.js';
import { InMemorySessionStore } from '../stores/InMemorySessionStore.js';
import { createSequentialIdFactory } from '../ids.js';
import { NullLogger } from '../../logging/NullLogger.js';
import type { SessionPorts } from '../ports.js';
import { LLMEventType } from '../../llm/LLMProvider.js';

function fixedTurnProvider() {
  return new FakeProvider(async function* (callIndex) {
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content: `回答${callIndex}` }, step: 1 },
    };
  });
}

function reload(store: InMemorySessionStore, sessionId: string) {
  const ports: SessionPorts = {
    store,
    confirm: async () => true,
    clock: { now: () => 5000 },
    ids: createSequentialIdFactory('restore'),
    logger: new NullLogger(),
  };
  return Session.load(sessionId, { config: makeConfig(), scope: makeScope(), ports });
}

describe('Session 恢复', () => {
  it('无摘要时按全量流水恢复', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, fixedTurnProvider());

    await collect(session.startRun('问题一'));
    await collect(session.startRun('问题二'));

    const restored = await reload(h.store, session.id);
    const history = restored.getHistory();
    expect(history.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
    expect(history[1].content).toBe('问题一');
    expect(history[3].content).toBe('问题二');
    expect(restored.currentStatus).toBe('idle');
  });

  it('存在摘要时：system → 最后摘要 → 覆盖边界之后的 Run', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, fixedTurnProvider());

    await collect(session.startRun('问题一'));
    await collect(session.startRun('问题二'));
    await h.store.appendSummary(session.id, {
      coveredBeforeTurnIndex: 2,
      text: '第一轮已压缩',
      createdAt: 1500,
    });

    const restored = await reload(h.store, session.id);
    const history = restored.getHistory();
    // 摘要本身是一条 user 角色的伪消息
    expect(history.map((m) => m.role)).toEqual(['system', 'user', 'user', 'assistant']);
    expect(history[1].content).toBe('[历史摘要]\n第一轮已压缩');
    // 覆盖边界之前的 Run 1 不再重放
    expect(history[2].content).toBe('问题二');
    expect(history[3].content).toBe('回答1');
  });

  it('未终局 Run：标记 interrupted 且不进入上下文', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(textScript('完成')));

    await collect(session.startRun('已完成的问题'));
    // 模拟进程崩溃：只有 header 落盘
    await h.store.appendRunHeader(session.id, {
      runId: 'run-crash',
      index: 2,
      input: '崩溃的轮次',
      startedAt: 2000,
    });

    const restored = await reload(h.store, session.id);
    const history = restored.getHistory();
    expect(history.map((m) => m.role)).toEqual(['system', 'user', 'assistant']);
    expect(history[1].content).toBe('已完成的问题');

    const loaded = await h.store.load(session.id);
    expect(loaded.runs[1].outcome).toEqual({ status: 'interrupted' });
  });

  it('真实压缩：摘要落盘并带覆盖边界，恢复顺序正确', async () => {
    const h = createHarness();
    const longInput = '长'.repeat(300);
    // 用小上下文窗口 + 短系统提示，确保首轮触发压缩
    const compactSession = await Session.create({
      config: makeConfig({ systemPrompt: '助手', contextTokens: 200 }),
      scope: h.scope,
      ports: h.ports,
    });
    h.useProvider(compactSession, new FakeProvider(async function* (callIndex) {
      if (callIndex === 0) {
        // 第一次调用是压缩摘要请求
        yield { type: LLMEventType.TextDelta, data: { delta: '压缩后的摘要' } };
        return;
      }
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '完成' }, step: 1 },
      };
    }));

    const { result } = await collect(compactSession.startRun(longInput));
    expect(result.outcome).toEqual({ status: 'completed', steps: 1 });

    const loaded = await h.store.load(compactSession.id);
    expect(loaded.summaries).toHaveLength(1);
    expect(loaded.summaries[0].coveredBeforeTurnIndex).toBe(1);
    expect(loaded.summaries[0].text).toBe('压缩后的摘要');

    const restored = await Session.load(compactSession.id, {
      config: makeConfig({ systemPrompt: '助手', contextTokens: 200 }),
      scope: h.scope,
      ports: h.ports,
    });
    const history = restored.getHistory();
    expect(history[0].role).toBe('system');
    expect(history[1].content).toBe('[历史摘要]\n压缩后的摘要');
    expect(history[2].content).toBe(longInput);
    expect(history[3].content).toBe('完成');
  });
});
