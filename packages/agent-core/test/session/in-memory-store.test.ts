/**
 * InMemorySessionStore 单测
 *
 * 覆盖 SessionStore 契约：创建、写前 header、终局补全、摘要、状态、加载与列表。
 */

import { describe, it, expect } from 'vitest';
import { SessionNotFoundError } from '../../src/session/errors';
import { InMemorySessionStore } from '../../src/session/stores/InMemorySessionStore';
import type { SessionMeta, TurnRecord } from '../../src/session/types';

function makeMeta(id: string, createdAt: number): SessionMeta {
  return {
    id,
    scope: { workspace: '/tmp/project', configSnapshot: { model: 'mock-model' } },
    status: 'idle',
    createdAt,
    updatedAt: createdAt,
    turnCount: 0,
  };
}

function makeRecord(): TurnRecord {
  return {
    turnId: 'turn-1',
    index: 1,
    input: '列目录',
    startedAt: 100,
    endedAt: 200,
    outcome: { status: 'completed', steps: 1 },
    messages: [
      { role: 'user', content: '列目录' },
      { role: 'assistant', content: '完成' },
    ],
  };
}

describe('InMemorySessionStore', () => {
  it('空会话：load 返回空流水', async () => {
    const store = new InMemorySessionStore();
    const meta = makeMeta('s1', 1);
    await store.create(meta);

    const loaded = await store.load('s1');
    expect(loaded.meta).toEqual(meta);
    expect(loaded.turns).toEqual([]);
    expect(loaded.summaries).toEqual([]);
  });

  it('header → finalize → load 往返一致', async () => {
    const store = new InMemorySessionStore();
    const meta = makeMeta('s1', 1);
    await store.create(meta);

    const record = makeRecord();
    await store.appendTurnHeader('s1', {
      turnId: record.turnId,
      index: record.index,
      input: record.input,
      startedAt: record.startedAt,
    });
    await store.finalizeTurn('s1', record);

    const loaded = await store.load('s1');
    expect(loaded.turns).toEqual([record]);
    expect(loaded.meta.turnCount).toBe(1);
  });

  it('只有 header 的会话：加载后标记为 interrupted', async () => {
    const store = new InMemorySessionStore();
    const meta = makeMeta('s1', 1);
    await store.create(meta);

    await store.appendTurnHeader('s1', {
      turnId: 'turn-2',
      index: 2,
      input: '未完成的轮次',
      startedAt: 300,
    });

    const loaded = await store.load('s1');
    expect(loaded.turns).toHaveLength(1);
    const turn = loaded.turns[0];
    expect(turn.turnId).toBe('turn-2');
    expect(turn.outcome).toEqual({ status: 'interrupted' });
    expect(turn.endedAt).toBe(300);
    expect(turn.messages).toEqual([]);
    expect(loaded.meta.turnCount).toBe(2);
  });

  it('摘要按 createdAt 升序，状态更新落到 meta', async () => {
    const store = new InMemorySessionStore();
    await store.create(makeMeta('s1', 1));

    await store.appendSummary('s1', { coveredBeforeTurnIndex: 3, text: '后写', createdAt: 20 });
    await store.appendSummary('s1', { coveredBeforeTurnIndex: 2, text: '先写', createdAt: 10 });
    await store.updateStatus('s1', 'closed', 30);

    const loaded = await store.load('s1');
    expect(loaded.summaries.map((s) => s.text)).toEqual(['先写', '后写']);
    expect(loaded.meta.status).toBe('closed');
    expect(loaded.meta.updatedAt).toBe(30);
  });

  it('list 按创建时间稳定排序', async () => {
    const store = new InMemorySessionStore();
    await store.create(makeMeta('s-b', 2));
    await store.create(makeMeta('s-c', 1));
    await store.create(makeMeta('s-a', 1));

    const metas = await store.list();
    expect(metas.map((m) => m.id)).toEqual(['s-a', 's-c', 's-b']);
  });

  it('读取结果是副本，外部修改不影响内部状态', async () => {
    const store = new InMemorySessionStore();
    await store.create(makeMeta('s1', 1));
    const record = makeRecord();
    await store.appendTurnHeader('s1', record);
    await store.finalizeTurn('s1', record);

    const loaded = await store.load('s1');
    loaded.turns[0].messages[0].content = '篡改';
    loaded.meta.scope.workspace = '/tmp/other';

    const again = await store.load('s1');
    expect(again.turns[0].messages[0].content).toBe('列目录');
    expect(again.meta.scope.workspace).toBe('/tmp/project');
  });

  it('未知会话抛 SessionNotFoundError', async () => {
    const store = new InMemorySessionStore();
    await expect(store.load('missing')).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});
