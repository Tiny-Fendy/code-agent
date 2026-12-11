/**
 * verificationStore 单测：首次探测 / 确认写入 / 失败保留可重试
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getVerificationSetup: vi.fn(),
  confirmVerification: vi.fn(),
}));

vi.mock('@/infrastructure/bridge', () => ({
  rpc: {
    chat: {
      getVerificationSetup: mocks.getVerificationSetup,
      confirmVerification: mocks.confirmVerification,
    },
  },
}));

import { useVerificationStore } from '../verificationStore';

const SUGGESTED = {
  status: 'suggested' as const,
  suggestions: [
    { command: 'pnpm test', source: 'memory' as const, detail: 'AGENTS.md 中的验证命令约定' },
  ],
  workspace: '/tmp/project',
};

beforeEach(() => {
  mocks.getVerificationSetup.mockReset();
  mocks.confirmVerification.mockReset();
  useVerificationStore.setState({
    status: 'loading',
    suggestions: [],
    current: null,
    workspace: null,
    dismissed: false,
    saving: false,
    error: null,
  });
});

describe('verificationStore', () => {
  it('探测到建议后进入 suggested，供界面提示确认', async () => {
    mocks.getVerificationSetup.mockResolvedValue(SUGGESTED);

    await useVerificationStore.getState().load();

    expect(useVerificationStore.getState()).toMatchObject({
      status: 'suggested',
      suggestions: SUGGESTED.suggestions,
      workspace: '/tmp/project',
      error: null,
    });
  });

  it('已配置时直接记录落盘命令，不再提示', async () => {
    const current = {
      version: 1 as const,
      command: 'pnpm check',
      source: 'override' as const,
      confirmedAt: 1,
    };
    mocks.getVerificationSetup.mockResolvedValue({
      status: 'configured',
      current,
      suggestions: [],
      workspace: '/tmp/project',
    });

    await useVerificationStore.getState().load();

    expect(useVerificationStore.getState()).toMatchObject({
      status: 'configured',
      current,
      suggestions: [],
    });
  });

  it('探测失败降级为 none，不阻塞对话', async () => {
    mocks.getVerificationSetup.mockRejectedValue(new Error('探测失败'));

    await useVerificationStore.getState().load();

    expect(useVerificationStore.getState()).toMatchObject({
      status: 'none',
      suggestions: [],
      error: '探测失败',
    });
  });

  it('确认成功后进入 configured 并清空建议', async () => {
    useVerificationStore.setState({ ...SUGGESTED, status: 'suggested' });
    mocks.confirmVerification.mockResolvedValue({
      version: 1,
      command: 'pnpm test',
      source: 'memory',
      confirmedAt: 1,
    });

    await expect(useVerificationStore.getState().confirm('  pnpm test  ', 'memory')).resolves.toBe(
      true,
    );

    expect(mocks.confirmVerification).toHaveBeenCalledWith('pnpm test', 'memory');
    expect(useVerificationStore.getState()).toMatchObject({
      status: 'configured',
      suggestions: [],
      saving: false,
    });
    expect(useVerificationStore.getState().current?.command).toBe('pnpm test');
  });

  it('空命令不发请求', async () => {
    await expect(useVerificationStore.getState().confirm('   ')).resolves.toBe(false);
    expect(mocks.confirmVerification).not.toHaveBeenCalled();
  });

  it('写入失败保持提示并记录错误，可重试', async () => {
    useVerificationStore.setState({ ...SUGGESTED, status: 'suggested' });
    mocks.confirmVerification.mockRejectedValue(new Error('EACCES'));

    await expect(useVerificationStore.getState().confirm('pnpm test')).resolves.toBe(false);

    expect(useVerificationStore.getState()).toMatchObject({
      status: 'suggested',
      saving: false,
      error: 'EACCES',
    });
  });
});
