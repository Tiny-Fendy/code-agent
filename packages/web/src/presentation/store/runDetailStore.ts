/**
 * Run 详情 store：变更列表、回滚与运行轨迹
 *
 * 只服务一个交互：从某轮助手消息打开「Run 详情」，读取该轮差异与轨迹。
 * 轨迹是只读观测数据；回滚是写操作：会覆盖这些文件在本轮之后的所有改动，
 * 调用前必须由 UI 二次确认。
 */

import { create } from 'zustand';
import type { FileDiff, RunTrace } from '@code-agent/contracts';
import { rpc } from '@/infrastructure/bridge';
import { chatSession } from '@/application/createChatSession';

interface RunDetailState {
  open: boolean;
  runId: string | null;
  files: FileDiff[];
  trace: RunTrace | null;
  loading: boolean;
  traceLoading: boolean;
  rolling: boolean;
  error: string | null;
  traceError: string | null;

  /** 打开并加载某轮差异与轨迹 */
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

  const fetchTrace = async (runId: string): Promise<RunTrace> =>
    rpc.chat.getRunTrace(chatSession.sessionId, runId);

  return {
    open: false,
    runId: null,
    files: [],
    trace: null,
    loading: false,
    traceLoading: false,
    rolling: false,
    error: null,
    traceError: null,

    openRun: async (runId) => {
      set({
        open: true,
        runId,
        files: [],
        trace: null,
        loading: true,
        traceLoading: true,
        error: null,
        traceError: null,
      });
      // 两个读取互不阻塞：轨迹失败不影响变更面板，反之亦然
      const [diff, trace] = await Promise.allSettled([fetchFiles(runId), fetchTrace(runId)]);
      set({
        files: diff.status === 'fulfilled' ? diff.value : [],
        loading: false,
        error: diff.status === 'rejected' ? message(diff.reason) : null,
        trace: trace.status === 'fulfilled' ? trace.value : null,
        traceLoading: false,
        traceError: trace.status === 'rejected' ? message(trace.reason) : null,
      });
    },

    close: () =>
      set({
        open: false,
        runId: null,
        files: [],
        trace: null,
        loading: false,
        traceLoading: false,
        rolling: false,
        error: null,
        traceError: null,
      }),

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
