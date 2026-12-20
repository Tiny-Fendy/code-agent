/**
 * permissionsStore 单测：工具清单与规则的加载 / 保存
 *
 * 只断言可观察状态：加载成功写入 tools + rules，失败不吞异常；
 * 保存成功更新规则，失败保留原规则并抛出。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionRules, PermissionToolInfo } from '@code-agent/contracts';

const mocks = vi.hoisted(() => ({
  getTools: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
}));

vi.mock('@/infrastructure/bridge', () => ({
  rpc: {
    permissions: {
      getTools: mocks.getTools,
      get: mocks.get,
      set: mocks.set,
    },
  },
}));

import { usePermissionsStore } from '../permissionsStore';

const TOOLS: PermissionToolInfo[] = [
  {
    name: 'read_file',
    description: '读取文件',
    readOnly: true,
    destructive: false,
    requiresConfirmation: false,
    protectedTool: false,
  },
  {
    name: 'finish',
    description: '结束',
    readOnly: true,
    destructive: false,
    requiresConfirmation: false,
    protectedTool: true,
  },
];

const RULES: PermissionRules = { allow: ['read_file'], deny: [] };

beforeEach(() => {
  vi.clearAllMocks();
  usePermissionsStore.setState({
    open: false,
    tools: [],
    rules: { allow: [], deny: [] },
    loading: false,
    saving: false,
  });
});

describe('permissionsStore.load', () => {
  it('并行读取工具清单与规则并写入状态', async () => {
    mocks.getTools.mockResolvedValue(TOOLS);
    mocks.get.mockResolvedValue(RULES);

    await usePermissionsStore.getState().load();

    const state = usePermissionsStore.getState();
    expect(state.tools).toEqual(TOOLS);
    expect(state.rules).toEqual(RULES);
    expect(state.loading).toBe(false);
  });

  it('读取失败时恢复 loading 并抛出，不覆盖已有状态', async () => {
    usePermissionsStore.setState({ tools: TOOLS, rules: RULES });
    mocks.getTools.mockRejectedValue(new Error('rpc down'));
    mocks.get.mockResolvedValue(RULES);

    await expect(usePermissionsStore.getState().load()).rejects.toThrow('rpc down');

    const state = usePermissionsStore.getState();
    expect(state.loading).toBe(false);
    expect(state.tools).toEqual(TOOLS);
  });
});

describe('permissionsStore.save', () => {
  it('保存成功后以入参作为新规则', async () => {
    mocks.set.mockResolvedValue(undefined);
    const next: PermissionRules = { allow: [], deny: ['run_command'] };

    await usePermissionsStore.getState().save(next);

    expect(mocks.set).toHaveBeenCalledWith(next);
    expect(usePermissionsStore.getState().rules).toEqual(next);
    expect(usePermissionsStore.getState().saving).toBe(false);
  });

  it('保存失败时保留旧规则并抛出', async () => {
    usePermissionsStore.setState({ rules: RULES });
    mocks.set.mockRejectedValue(new Error('写入失败'));

    await expect(
      usePermissionsStore.getState().save({ allow: [], deny: ['run_command'] }),
    ).rejects.toThrow('写入失败');

    const state = usePermissionsStore.getState();
    expect(state.rules).toEqual(RULES);
    expect(state.saving).toBe(false);
  });
});
