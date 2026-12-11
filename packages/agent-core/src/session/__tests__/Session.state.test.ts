/**
 * Session 状态机测试
 *
 * 覆盖合法/非法转移、忙锁、中断、关闭、确认状态与 fail closed。
 * Agent 的 LLM 通过注入假 Provider 替换，不触碰真实网络与文件系统。
 */

import { describe, it, expect } from 'vitest';
import type { SessionPorts } from '../ports.js';
import type { Session } from '../Session.js';
import { SessionBusyError, SessionClosedError } from '../errors.js';
import { FakeProvider, collect, createHarness, textScript, toolThenTextScript } from '../../../testkit/session.js';
import { LLMEventType } from '../../llm/LLMProvider.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Session 状态机', () => {
  it('创建后为 idle，元信息落盘', async () => {
    const h = createHarness();
    const session = await h.create();

    expect(session.currentStatus).toBe('idle');
    expect(session.runCount).toBe(0);
    const metas = await h.store.list();
    expect(metas).toHaveLength(1);
    expect(metas[0].id).toBe(session.id);
    expect(metas[0].scope).toEqual(h.scope);
    expect(metas[0].status).toBe('idle');
  });

  it('执行中再次 startRun 抛 SessionBusyError', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(textScript('完成')));

    const gen = session.startRun('第一轮');
    let busy: unknown;
    try {
      session.startRun('第二轮');
    } catch (err) {
      busy = err;
    }
    expect(busy).toBeInstanceOf(SessionBusyError);
    expect(busy).toMatchObject({ code: 'session_busy' });

    // 中断半开的轮次，避免测试悬挂
    session.abort();
    await collect(gen);
    expect(session.currentStatus).toBe('idle');
  });

  it('closed 后不可再写入，close 幂等', async () => {
    const h = createHarness();
    const session = await h.create();

    await session.close();
    expect(session.currentStatus).toBe('closed');
    expect(await h.storedStatus(session.id)).toBe('closed');

    await session.close();
    expect(session.currentStatus).toBe('closed');

    let closed: unknown;
    try {
      session.startRun('关闭之后');
    } catch (err) {
      closed = err;
    }
    expect(closed).toBeInstanceOf(SessionClosedError);
    expect(closed).toMatchObject({ code: 'session_closed' });
  });

  it('abort 只终止当前轮，结束后回 idle 并可继续下一轮', async () => {
    const h = createHarness();
    const session = await h.create();
    const provider = new FakeProvider(async function* (callIndex) {
      if (callIndex === 0) {
        yield { type: LLMEventType.TextDelta, data: { delta: '半截' } };
        await sleep(20);
        yield {
          type: LLMEventType.MessageComplete,
          data: { message: { role: 'assistant', content: '不该到达' }, step: 1 },
        };
        return;
      }
      yield* textScript('第二轮完成')();
    });
    h.useProvider(session, provider);

    const gen = session.startRun('第一轮');
    const first = await gen.next();
    expect(first.done).toBe(false);

    session.abort();
    const { result } = await collect(gen);
    expect(result.outcome).toEqual({ status: 'aborted' });
    expect(session.currentStatus).toBe('idle');

    const second = await collect(session.startRun('第二轮'));
    expect(second.result.outcome).toEqual({ status: 'completed', steps: 1 });
    expect(session.currentStatus).toBe('idle');
    expect(session.runCount).toBe(2);
  });

  it('轮次中 close：进入终态并补全该轮记录', async () => {
    const h = createHarness();
    const session = await h.create();
    const provider = new FakeProvider(async function* () {
      yield { type: LLMEventType.TextDelta, data: { delta: '半截' } };
      await sleep(20);
      yield {
        type: LLMEventType.MessageComplete,
        data: { message: { role: 'assistant', content: '不该到达' }, step: 1 },
      };
    });
    h.useProvider(session, provider);

    const gen = session.startRun('第一轮');
    await gen.next();
    await session.close();

    const { result } = await collect(gen);
    expect(result.outcome).toEqual({ status: 'aborted' });
    expect(session.currentStatus).toBe('closed');

    const loaded = await h.store.load(session.id);
    expect(loaded.runs).toHaveLength(1);
    expect(loaded.runs[0].outcome).toEqual({ status: 'aborted' });
    expect(loaded.meta.status).toBe('closed');
  });
});

describe('Session 确认端口', () => {
  it('确认期间状态为 awaiting_confirm，决议返回后恢复 running', async () => {
    const h = createHarness();
    let session!: Session;
    const statuses: string[] = [];
    h.confirm.mockImplementation(async () => {
      statuses.push(session.currentStatus);
      return true;
    });

    session = await h.create();
    h.useProvider(session, new FakeProvider(toolThenTextScript('已执行')));

    await collect(session.startRun('执行命令'));
    expect(statuses).toEqual(['awaiting_confirm']);
    expect(session.currentStatus).toBe('idle');
  });

  it('确认端口缺失：高危工具一律拒绝且不执行', async () => {
    const h = createHarness();
    const ports: SessionPorts = {
      ...h.ports,
      confirm: undefined as unknown as SessionPorts['confirm'],
    };
    const session = await h.create({ ports });
    h.useProvider(session, new FakeProvider(toolThenTextScript()));

    const { events } = await collect(session.startRun('执行命令'));
    expect(events.some((e) => e.type === 'tool_call_start')).toBe(false);
    const denied = events.find((e) => e.type === 'tool_call_result');
    expect(denied?.type === 'tool_call_result' && denied.data.result).toMatchObject({
      success: false,
      error: '用户拒绝了本次工具调用',
    });
  });

  it('确认端口异常：按拒绝处理', async () => {
    const h = createHarness();
    h.confirm.mockRejectedValue(new Error('confirm bridge down'));
    const session = await h.create();
    h.useProvider(session, new FakeProvider(toolThenTextScript()));

    const { events } = await collect(session.startRun('执行命令'));
    expect(events.some((e) => e.type === 'tool_call_start')).toBe(false);
    expect(session.currentStatus).toBe('idle');
  });

  it('确认请求携带 sessionId 与 runId', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(toolThenTextScript('已执行')));

    const { result, events } = await collect(session.startRun('执行命令'));
    const confirmEvent = events.find((e) => e.type === 'tool_call_confirm');
    expect(confirmEvent).toBeTruthy();
    expect(h.confirm).toHaveBeenCalledTimes(1);

    const request = h.confirm.mock.calls[0][0];
    expect(request.sessionId).toBe(session.id);
    expect(request.runId).toBe(result.runId);
    expect(request.toolCall.name).toBe('run_command');
  });
});
