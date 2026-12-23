/**
 * SessionStore 契约测试（测试辅助，不参与构建）
 *
 * 同一组用例同时跑 `InMemorySessionStore` 与 `JsonSessionStore`，
 * 防止两套实现的语义漂移。新增契约用例必须先在这里落地。
 */

import { describe, expect, it } from 'vitest';
import { SessionNotFoundError } from '@code-agent/agent-core';
import type {
  RunRecord,
  SessionMeta,
  SessionStore,
} from '@code-agent/agent-core';

export type SessionStoreFactory = () => SessionStore | Promise<SessionStore>;

export function makeMeta(id: string, createdAt: number): SessionMeta {
  return {
    id,
    scope: { workspace: '/tmp/project', configSnapshot: { model: 'mock-model' } },
    status: 'idle',
    createdAt,
    updatedAt: createdAt,
    runCount: 0,
  };
}

export function makeRecord(): RunRecord {
  return {
    runId: 'run-1',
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

export function describeSessionStoreContract(
  name: string,
  createStore: SessionStoreFactory,
): void {
  describe(`SessionStore 契约：${name}`, () => {
    it('空会话：load 返回空流水', async () => {
      const store = await createStore();
      const meta = makeMeta('s1', 1);
      await store.create(meta);

      const loaded = await store.load('s1');
      expect(loaded.meta).toEqual(meta);
      expect(loaded.runs).toEqual([]);
      expect(loaded.summaries).toEqual([]);
    });

    it('header → finalize → load 往返一致', async () => {
      const store = await createStore();
      const meta = makeMeta('s1', 1);
      await store.create(meta);

      const record = makeRecord();
      await store.appendRunHeader('s1', {
        runId: record.runId,
        index: record.index,
        input: record.input,
        startedAt: record.startedAt,
      });
      await store.finalizeRun('s1', record);

      const loaded = await store.load('s1');
      expect(loaded.runs).toEqual([record]);
      expect(loaded.meta.runCount).toBe(1);
    });

    it('只有 header 的会话：加载后标记为 interrupted', async () => {
      const store = await createStore();
      const meta = makeMeta('s1', 1);
      await store.create(meta);

      await store.appendRunHeader('s1', {
        runId: 'run-2',
        index: 2,
        input: '未完成的轮次',
        startedAt: 300,
      });

      const loaded = await store.load('s1');
      expect(loaded.runs).toHaveLength(1);
      const run = loaded.runs[0];
      expect(run?.runId).toBe('run-2');
      expect(run?.outcome).toEqual({ status: 'interrupted' });
      expect(run?.endedAt).toBe(300);
      expect(run?.messages).toEqual([]);
      expect(loaded.meta.runCount).toBe(2);
    });

    it('摘要按 createdAt 升序，状态更新落到 meta', async () => {
      const store = await createStore();
      await store.create(makeMeta('s1', 1));

      await store.appendSummary('s1', {
        coveredBeforeTurnIndex: 3,
        text: '后写',
        createdAt: 20,
      });
      await store.appendSummary('s1', {
        coveredBeforeTurnIndex: 2,
        text: '先写',
        createdAt: 10,
      });
      await store.updateStatus('s1', 'closed', 30);

      const loaded = await store.load('s1');
      expect(loaded.summaries.map((summary) => summary.text)).toEqual([
        '先写',
        '后写',
      ]);
      expect(loaded.meta.status).toBe('closed');
      expect(loaded.meta.updatedAt).toBe(30);
    });

    it('模式更新落到 meta，未设置时缺省不造字段', async () => {
      const store = await createStore();
      await store.create(makeMeta('s1', 1));

      const fresh = await store.load('s1');
      expect(fresh.meta.mode).toBeUndefined();

      await store.updateMode('s1', 'plan', 40);
      const loaded = await store.load('s1');
      expect(loaded.meta.mode).toBe('plan');
      expect(loaded.meta.updatedAt).toBe(40);

      await store.updateMode('s1', 'build', 50);
      const back = await store.load('s1');
      expect(back.meta.mode).toBe('build');
      expect(back.meta.updatedAt).toBe(50);
    });

    it('任务清单全量覆盖，未写过时为空', async () => {
      const store = await createStore();
      await store.create(makeMeta('s1', 1));
      expect((await store.load('s1')).todos).toEqual([]);

      await store.saveTodos('s1', [{ content: 'A', status: 'pending' }]);
      expect((await store.load('s1')).todos).toEqual([{ content: 'A', status: 'pending' }]);

      // 整体替换而不是追加
      await store.saveTodos('s1', [{ content: 'B', status: 'completed' }]);
      expect((await store.load('s1')).todos).toEqual([{ content: 'B', status: 'completed' }]);

      await store.saveTodos('s1', []);
      expect((await store.load('s1')).todos).toEqual([]);
    });

    it('list 按创建时间稳定排序', async () => {
      const store = await createStore();
      await store.create(makeMeta('s-b', 2));
      await store.create(makeMeta('s-c', 1));
      await store.create(makeMeta('s-a', 1));

      const metas = await store.list();
      expect(metas.map((meta) => meta.id)).toEqual(['s-a', 's-c', 's-b']);
    });

    it('读取结果是副本，外部修改不影响内部状态', async () => {
      const store = await createStore();
      await store.create(makeMeta('s1', 1));
      const record = makeRecord();
      await store.appendRunHeader('s1', record);
      await store.finalizeRun('s1', record);

      const loaded = await store.load('s1');
      loaded.runs[0]!.messages[0]!.content = '篡改';
      loaded.meta.scope.workspace = '/tmp/other';

      const again = await store.load('s1');
      expect(again.runs[0]?.messages[0]?.content).toBe('列目录');
      expect(again.meta.scope.workspace).toBe('/tmp/project');
    });

    it('未知会话抛 SessionNotFoundError', async () => {
      const store = await createStore();
      await expect(store.load('missing')).rejects.toBeInstanceOf(
        SessionNotFoundError,
      );
    });

    it('重复 create 被拒绝', async () => {
      const store = await createStore();
      await store.create(makeMeta('s1', 1));
      await expect(store.create(makeMeta('s1', 2))).rejects.toThrow(/已存在/);
    });
  });
}
