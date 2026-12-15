/**
 * runDetailStore：加载差异、回滚后刷新、失败保留错误
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRunDiff: vi.fn(),
  rollbackRun: vi.fn(),
}));

vi.mock('@/infrastructure/bridge', () => ({
  rpc: { chat: { getRunDiff: mocks.getRunDiff, rollbackRun: mocks.rollbackRun } },
}));

vi.mock('@/application/createChatSession', () => ({
  chatSession: { sessionId: 'sess-1' },
}));

import { useRunDetailStore } from '../runDetailStore';

const FILES = [
  { path: 'a.ts', status: 'modified' as const, diff: '- old\n+ new' },
];

beforeEach(() => {
  mocks.getRunDiff.mockReset();
  mocks.rollbackRun.mockReset();
  useRunDetailStore.setState({
    open: false,
    runId: null,
    files: [],
    loading: false,
    rolling: false,
    error: null,
  });
});

describe('runDetailStore', () => {
  it('打开某轮：按当前会话读取差异', async () => {
    mocks.getRunDiff.mockResolvedValue({ sessionId: 'sess-1', runId: 'r1', files: FILES });

    await useRunDetailStore.getState().openRun('r1');

    expect(mocks.getRunDiff).toHaveBeenCalledWith('sess-1', 'r1');
    const state = useRunDetailStore.getState();
    expect(state.open).toBe(true);
    expect(state.runId).toBe('r1');
    expect(state.files).toEqual(FILES);
    expect(state.loading).toBe(false);
  });

  it('读取失败：记录错误，抽屉保持打开', async () => {
    mocks.getRunDiff.mockRejectedValue(new Error('读取失败'));

    await useRunDetailStore.getState().openRun('r1');

    const state = useRunDetailStore.getState();
    expect(state.error).toBe('读取失败');
    expect(state.open).toBe(true);
    expect(state.files).toEqual([]);
  });

  it('回滚指定文件：调用后刷新差异', async () => {
    mocks.getRunDiff.mockResolvedValue({ sessionId: 'sess-1', runId: 'r1', files: FILES });
    mocks.rollbackRun.mockResolvedValue({ sessionId: 'sess-1', runId: 'r1', files: [] });

    await useRunDetailStore.getState().openRun('r1');
    const ok = await useRunDetailStore.getState().rollback(['a.ts']);

    expect(ok).toBe(true);
    expect(mocks.rollbackRun).toHaveBeenCalledWith('sess-1', 'r1', ['a.ts']);
    expect(mocks.getRunDiff).toHaveBeenCalledTimes(2);
  });

  it('回滚失败：返回 false 并记录错误', async () => {
    mocks.getRunDiff.mockResolvedValue({ sessionId: 'sess-1', runId: 'r1', files: FILES });
    mocks.rollbackRun.mockRejectedValue(new Error('写入失败'));

    await useRunDetailStore.getState().openRun('r1');
    const ok = await useRunDetailStore.getState().rollback();

    expect(ok).toBe(false);
    expect(useRunDetailStore.getState().error).toBe('写入失败');
  });
});
