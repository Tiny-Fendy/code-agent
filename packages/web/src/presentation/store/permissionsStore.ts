/**
 * 权限 store：工具清单与 allow / deny 规则的读取、保存
 *
 * 与 settingsStore 同约定：只在 store 里做状态流转，异常原样抛给组件层提示。
 */

import { create } from 'zustand';
import type { PermissionRules, PermissionToolInfo } from '@code-agent/contracts';
import { rpc } from '@/infrastructure/bridge';

const EMPTY_RULES: PermissionRules = { allow: [], deny: [] };

interface PermissionsState {
  open: boolean;
  tools: PermissionToolInfo[];
  rules: PermissionRules;
  loading: boolean;
  saving: boolean;

  openPermissions: () => void;
  closePermissions: () => void;
  load: () => Promise<void>;
  save: (rules: PermissionRules) => Promise<void>;
}

export const usePermissionsStore = create<PermissionsState>((set) => ({
  open: false,
  tools: [],
  rules: EMPTY_RULES,
  loading: false,
  saving: false,

  openPermissions: () => set({ open: true }),
  closePermissions: () => set({ open: false }),

  load: async () => {
    set({ loading: true });
    try {
      const [tools, rules] = await Promise.all([
        rpc.permissions.getTools(),
        rpc.permissions.get(),
      ]);
      set({ tools, rules, loading: false });
    } catch (err) {
      set({ loading: false });
      throw err;
    }
  },

  save: async (rules) => {
    set({ saving: true });
    try {
      await rpc.permissions.set(rules);
      set({ rules, saving: false });
    } catch (err) {
      set({ saving: false });
      throw err;
    }
  },
}));
