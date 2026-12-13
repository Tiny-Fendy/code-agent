/**
 * 历史会话 store：列表 / 只读流水 / 新建会话
 *
 * 恢复失败信息随列表响应一起返回（不单独发起 RPC），列表加载后常驻在 store 中，
 * 由顶栏红点与历史抽屉内的 Alert 共同呈现，避免 getter 悬空。
 */

import { create } from 'zustand';
import type {
  RecoveryFailure,
  SessionSummary,
  SessionTranscript,
} from '@code-agent/contracts';
import { rpc } from '@/infrastructure/bridge';
import { chatSession } from '@/application/createChatSession';

interface SessionHistoryState {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  recoveryFailure: RecoveryFailure | null;
  loading: boolean;
  error: string | null;

  drawerOpen: boolean;
  selectedSessionId: string | null;
  transcript: SessionTranscript | null;
  transcriptLoading: boolean;
  creating: boolean;

  loadSessions: () => Promise<void>;
  openHistory: () => void;
  closeHistory: () => void;
  selectSession: (sessionId: string) => Promise<void>;
  createSession: () => Promise<void>;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const useSessionHistoryStore = create<SessionHistoryState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  recoveryFailure: null,
  loading: false,
  error: null,

  drawerOpen: false,
  selectedSessionId: null,
  transcript: null,
  transcriptLoading: false,
  creating: false,

  loadSessions: async () => {
    set({ loading: true, error: null });
    try {
      const result = await rpc.chat.listSessions();
      set({
        sessions: result.sessions,
        activeSessionId: result.activeSessionId,
        recoveryFailure: result.recoveryFailure,
        loading: false,
      });
    } catch (err) {
      set({ loading: false, error: `历史会话加载失败：${messageOf(err)}` });
    }
  },

  openHistory: () => {
    set({ drawerOpen: true });
    void get().loadSessions();
  },

  closeHistory: () => set({ drawerOpen: false }),

  selectSession: async (sessionId) => {
    set({
      selectedSessionId: sessionId,
      transcript: null,
      transcriptLoading: true,
      error: null,
    });
    try {
      const transcript = await rpc.chat.getTranscript(sessionId);
      // 快速切换时丢弃过期响应
      if (get().selectedSessionId !== sessionId) return;
      set({ transcript, transcriptLoading: false });
    } catch (err) {
      if (get().selectedSessionId !== sessionId) return;
      set({
        transcriptLoading: false,
        error: `会话内容读取失败：${messageOf(err)}`,
      });
    }
  },

  createSession: async () => {
    set({ creating: true, error: null });
    try {
      const info = await rpc.chat.createSession();
      chatSession.newSession(
        info.sessionId,
        Boolean(info.scope.projectMemory?.oversized),
      );
      set({
        activeSessionId: info.sessionId,
        drawerOpen: false,
        selectedSessionId: null,
        transcript: null,
        creating: false,
      });
      await get().loadSessions();
    } catch (err) {
      set({ creating: false, error: `新建会话失败：${messageOf(err)}` });
    }
  },
}));
