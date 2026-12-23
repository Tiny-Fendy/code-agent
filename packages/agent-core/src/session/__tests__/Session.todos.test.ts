/**
 * 会话任务清单：从 todo_write 事件流派生、落盘与恢复
 */

import { describe, expect, it } from 'vitest';
import { FakeProvider, collect, createHarness, textScript } from '../../../testkit/session.js';
import { LLMEventType } from '../../llm/LLMProvider.js';
import type { TodoItem } from '../../tools/todo/types.js';

/** 首轮调用 todo_write，次轮给文本收口 */
function todoScript(todos: TodoItem[], toolCallId = 'tc-todo') {
  return async function* (callIndex: number): AsyncGenerator<any> {
    if (callIndex === 0) {
      yield {
        type: LLMEventType.MessageComplete,
        data: {
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: toolCallId, name: 'todo_write', arguments: { todos } }],
          },
          step: 1,
        },
      };
      return;
    }
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content: '继续' }, step: 1 },
    };
  };
}

const TODOS: TodoItem[] = [
  { content: '读代码', status: 'completed' },
  { content: '改实现', status: 'in_progress' },
];

describe('会话任务清单', () => {
  it('todo_write 成功后发出 todo_updated 并落盘', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(todoScript(TODOS) as any));

    const { events } = await collect(session.startRun('拆一下任务'));

    const todoEvent = events.find((event) => event.type === 'todo_updated');
    expect(todoEvent).toBeDefined();
    expect(todoEvent).toMatchObject({
      sessionId: session.id,
      data: { todos: TODOS },
    });
    expect(session.getSessionInfo().todos).toEqual(TODOS);
    expect((await h.store.load(session.id)).todos).toEqual(TODOS);
  });

  it('恢复会话后清单仍在', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(todoScript(TODOS) as any));
    await collect(session.startRun('拆一下任务'));

    const restored = await h.load(session.id);

    expect(restored.getSessionInfo().todos).toEqual(TODOS);
  });

  it('工具校验失败时清单不更新、不发事件', async () => {
    const h = createHarness();
    const session = await h.create();
    const invalid: TodoItem[] = [
      { content: 'A', status: 'in_progress' },
      { content: 'B', status: 'in_progress' },
    ];
    h.useProvider(session, new FakeProvider(todoScript(invalid) as any));

    const { events } = await collect(session.startRun('拆一下任务'));

    expect(events.some((event) => event.type === 'todo_updated')).toBe(false);
    expect(session.getSessionInfo().todos).toEqual([]);
    expect((await h.store.load(session.id)).todos).toEqual([]);
  });

  it('没有调用 todo_write 的轮次不会产生清单事件', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(textScript('普通回答')));

    const { events } = await collect(session.startRun('你好'));

    expect(events.some((event) => event.type === 'todo_updated')).toBe(false);
    expect(session.getSessionInfo().todos).toEqual([]);
  });

  it('再次提交是整体替换，不是追加', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(todoScript(TODOS) as any));
    await collect(session.startRun('第一版清单'));

    h.useProvider(
      session,
      new FakeProvider(todoScript([{ content: '只剩一项', status: 'pending' }]) as any),
    );
    await collect(session.startRun('第二版清单'));

    expect(session.getSessionInfo().todos).toEqual([
      { content: '只剩一项', status: 'pending' },
    ]);
  });
});
