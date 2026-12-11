/**
 * 验证路径 store：首次打开项目的确认入口
 *
 * 状态只服务一个交互：宿主探测到建议命令后，让用户确认一次并写入 `.agent/`。
 * 确认成功后回到静默态（后续会话直接读 `.agent/`，不再打扰）；
 * 「暂不」只是本次运行内的抑制，不写任何文件。
 */

import { create } from 'zustand';
import type {
  VerificationConfig,
  VerificationSetup,
  VerificationSuggestion,
  VerificationSource,
} from '@code-agent/contracts';
import { rpc } from '@/infrastructure/bridge';

type VerificationStatus = VerificationSetup['status'] | 'loading';

interface VerificationState {
  status: VerificationStatus;
  suggestions: VerificationSuggestion[];
  current: VerificationConfig | null;
  workspace: string | null;
  /** 本次运行选择「暂不设置」：抑制提示，不落盘 */
  dismissed: boolean;
  saving: boolean;
  error: string | null;

  /** 读取探测结果；已配置时同时记录 current */
  load: () => Promise<void>;
  /** 确认命令：写入成功返回 true，失败保持提示可重试 */
  confirm: (command: string, source?: VerificationSource) => Promise<boolean>;
  dismiss: () => void;
}

export const useVerificationStore = create<VerificationState>((set, get) => ({
  status: 'loading',
  suggestions: [],
  current: null,
  workspace: null,
  dismissed: false,
  saving: false,
  error: null,

  load: async () => {
    // 换项目即重新询问：上一次的「暂不」只对上一个工作区有效
    set({ status: 'loading', error: null, dismissed: false });
    try {
      const setup = await rpc.chat.getVerificationSetup();
      set({
        status: setup.status,
        suggestions: setup.suggestions,
        current: setup.current ?? null,
        workspace: setup.workspace,
      });
    } catch (err) {
      // 探测失败不打扰对话：静默回到 none，用户可用「重新探测」再次触发
      set({
        status: 'none',
        suggestions: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  confirm: async (command, source) => {
    const trimmed = command.trim();
    if (!trimmed || get().saving) return false;
    set({ saving: true, error: null });
    try {
      const config = await rpc.chat.confirmVerification(trimmed, source);
      set({
        status: 'configured',
        current: config,
        suggestions: [],
        saving: false,
      });
      return true;
    } catch (err) {
      set({
        saving: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },

  dismiss: () => set({ dismissed: true }),
}));
