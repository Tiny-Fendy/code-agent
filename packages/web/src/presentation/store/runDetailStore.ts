/**
 * Run 详情 store：变更列表与回滚
 *
 * 只服务一个交互：从某轮助手消息打开「Run 详情」，读取该轮差异并可选择回滚。
 * 回滚是写操作：会覆盖这些文件在本轮之后的所有改动，调用前必须由 UI 二次确认。
 */

import { create } from 'zustand';
import type { FileDiff } from '@code-agent/contracts';
import { rpc } from '@/infrastructure/bridge';
import { chatSession } from '@/application/createChatSession';

interface RunDetailState {
  open: boolean;
  runId: string | null;
  files: FileDiff[];
  loading: boolean;
  rolling: boolean;
  error: string | null;

  /** 打开并加载某轮差异 */
  openRun: (runId: string) => Promise<void>;
  close: () => void;
  /** 重新读取当前轮差异（回滚后刷新） */
  reload: () => Promise<void>;
  /** 回滚指定路径；缺省表示全部。成功返回 true */
  rollback: (paths?: string[]) => Promise<boolean>;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const useRunDetailStore = create<RunDetailState>((set, get) => {
  const fetchFiles = async (runId: string): Promise<FileDiff[]> => {
    const diff = await rpc.chat.getRunDiff(chatSession.sessionId, runId);
    return diff.files;
  };

  return {
    open: false,
    runId: null,
    files: [],
    loading: false,
    rolling: false,
    error: null,

    openRun: async (runId) => {
      set({ open: true, runId, files: [], loading: true, error: null });
      try {
        set({ files: await fetchFiles(runId), loading: false });
      } catch (err) {
        set({ loading: false, error: message(err) });
      }
    },

    close: () =>
      set({ open: false, runId: null, files: [], loading: false, rolling: false, error: null }),

    reload: async () => {
      const runId = get().runId;
      if (!runId) return;
      set({ loading: true, error: null });
      try {
        set({ files: await fetchFiles(runId), loading: false });
      } catch (err) {
        set({ loading: false, error: message(err) });
      }
    },

    rollback: async (paths) => {
      const { runId, rolling } = get();
      if (!runId || rolling) return false;
      set({ rolling: true, error: null });
      try {
        await rpc.chat.rollbackRun(chatSession.sessionId, runId, paths);
        set({ rolling: false });
        await get().reload();
        return true;
      } catch (err) {
        set({ rolling: false, error: message(err) });
        return false;
      }
    },
  };
});
