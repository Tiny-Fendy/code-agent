/**
 * Session 模式测试
 *
 * 关注：缺省 build、切模式落盘与恢复、非 idle 拒绝切换、closed 拒绝切换，
 * 以及模式对实际发给 LLM 的工具清单生效。
 */

import { describe, expect, it } from 'vitest';
import { SessionBusyError, SessionClosedError } from '../errors.js';
import {
  FakeProvider,
  collect,
  createHarness,
  textScript,
} from '../../../testkit/session.js';

describe('Session 模式', () => {
  it('缺省为 build，并随 meta 落盘', async () => {
    const h = createHarness();
    const session = await h.create();

    expect(session.getSessionInfo().mode).toBe('build');
    const loaded = await h.store.load(session.id);
    expect(loaded.meta.mode).toBe('build');
  });

  it('setMode 更新会话信息并落盘，恢复后保持', async () => {
    const h = createHarness();
    const session = await h.create();

    const info = await session.setMode('plan');
    expect(info.mode).toBe('plan');
    expect((await h.store.load(session.id)).meta.mode).toBe('plan');

    const restored = await h.load(session.id);
    expect(restored.getSessionInfo().mode).toBe('plan');
  });

  it('切回 build 同样落盘，重复设置同一模式是空操作', async () => {
    const h = createHarness();
    const session = await h.create();

    await session.setMode('plan');
    const at = h.time.current;
    h.time.current = at + 500;

    expect((await session.setMode('plan')).mode).toBe('plan');
    // 幂等：不推进 updatedAt
    expect((await h.store.load(session.id)).meta.updatedAt).toBe(at);

    h.time.current = at + 1000;
    await session.setMode('build');
    const loaded = await h.store.load(session.id);
    expect(loaded.meta.mode).toBe('build');
    expect(loaded.meta.updatedAt).toBe(at + 1000);
  });

  it('运行中切换抛 SessionBusyError', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, new FakeProvider(textScript('完成')));

    const gen = session.startRun('第一轮');
    let busy: unknown;
    try {
      await session.setMode('plan');
    } catch (err) {
      busy = err;
    }
    expect(busy).toBeInstanceOf(SessionBusyError);

    // 收口半开轮次，避免测试悬挂
    session.abort();
    await collect(gen);
    expect(session.currentStatus).toBe('idle');
  });

  it('closed 后切换抛 SessionClosedError', async () => {
    const h = createHarness();
    const session = await h.create();
    await session.close();

    await expect(session.setMode('plan')).rejects.toBeInstanceOf(SessionClosedError);
  });

  it('plan 模式下发给 LLM 的工具清单不含写工具', async () => {
    const h = createHarness();
    const session = await h.create();
    await session.setMode('plan');
    const provider = new FakeProvider(textScript('计划如下'));
    h.useProvider(session, provider);

    await collect(session.startRun('给个方案'));

    const names = (provider.calls[0]?.tools ?? []).map((tool) => tool.name);
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('edit_file');
    expect(names).not.toContain('run_command');
    expect(names).toContain('read_file');
  });
});
