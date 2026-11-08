/**
 * 设置 store：AppConfig 的读取 / 保存 / 连接测试
 *
 * 错误处理约定：store 只管状态流转，RPC 异常原样抛给调用方，
 * 由组件层决定如何提示（antd message / 表单内联错误）。
 */

import { create } from 'zustand';
import type { AppConfig, ConfigStatus, TestConnResult } from '@code-agent/contracts';
import { rpc } from '@/infrastructure/bridge';

interface SettingsState {
  /** 当前配置（未加载完成时为 null，顶栏据此刻意展示占位） */
  config: AppConfig | null;
  /** 配置存储状态：加密可用性与 apiKey 落盘形态，供设置页显式提示 */
  status: ConfigStatus | null;
  loading: boolean;
  saving: boolean;

  /** 设置弹窗开关：放 store 里让多个入口（顶栏按钮等）共享 */
  open: boolean;
  openSettings: () => void;
  closeSettings: () => void;

  loadConfig: () => Promise<void>;
  saveConfig: (config: AppConfig) => Promise<void>;
  testConnection: () => Promise<TestConnResult>;
}

export const useSettingsStore = create<SettingsState>((set) => ({
  config: null,
  status: null,
  loading: false,
  saving: false,
  open: false,

  openSettings: () => set({ open: true }),
  closeSettings: () => set({ open: false }),

  loadConfig: async () => {
    set({ loading: true });
    try {
      const [config, status] = await Promise.all([
        rpc.config.get(),
        rpc.config.getStatus(),
      ]);
      set({ config, status, loading: false });
    } catch (err) {
      set({ loading: false });
      throw err;
    }
  },

  saveConfig: async (config) => {
    set({ saving: true });
    try {
      await rpc.config.set(config);
      // 保存后落盘形态可能改变（明文 → 密文），刷新状态供提示使用；
      // 状态读取失败不影响保存结果。
      const status = await rpc.config.getStatus().catch(() => null);
      set({ config, ...(status ? { status } : {}), saving: false });
    } catch (err) {
      set({ saving: false });
      throw err;
    }
  },

  testConnection: () => rpc.config.testConnection(),
}));
