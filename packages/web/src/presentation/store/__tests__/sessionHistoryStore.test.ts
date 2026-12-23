/**
 * sessionHistoryStore 单测：历史列表 / 选中流水 / 新建会话
 *
 * 用假 RPC 与假 ChatSessionService 验证状态流转，重点覆盖快速切换时
 * 过期响应（成功与失败）不能覆盖新选中会话的防覆盖逻辑。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SessionInfo,
  SessionSummary,
  SessionTranscript,
} from '@code-agent/contracts';

const mocks = vi.hoisted(() => ({
  listSessions: vi.fn(),
  getTranscript: vi.fn(),
  createSession: vi.fn(),
  newSession: vi.fn(),
}));

vi.mock('@/infrastructure/bridge', () => ({
  rpc: {
    chat: {
      listSessions: mocks.listSessions,
      getTranscript: mocks.getTranscript,
      createSession: mocks.createSession,
    },
  },
}));

vi.mock('@/application/createChatSession', () => ({
  chatSession: { newSession: mocks.newSession },
}));

import { useSessionHistoryStore } from '../sessionHistoryStore';

const initialState = {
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
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function summary(sessionId: string, updatedAt = 1): SessionSummary {
  return {
    sessionId,
    status: 'idle',
    workspace: '/tmp/project',
    model: 'mock',
    createdAt: 1,
    updatedAt,
    runCount: 1,
  };
}

function transcript(sessionId: string, text: string): SessionTranscript {
  return {
    sessionId,
    status: 'idle',
    messages: [{ id: `${sessionId}:m1`, role: 'user', text }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useSessionHistoryStore.setState(initialState);
});

describe('加载历史列表', () => {
  it('写入会话、活动会话与恢复失败信息', async () => {
    mocks.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s0')],
      activeSessionId: 's1',
      recoveryFailure: { sessionId: 's0', message: '上次恢复失败' },
    });

    await useSessionHistoryStore.getState().loadSessions();

    const state = useSessionHistoryStore.getState();
    expect(state.sessions.map((item) => item.sessionId)).toEqual(['s1', 's0']);
    expect(state.activeSessionId).toBe('s1');
    expect(state.recoveryFailure).toEqual({
      sessionId: 's0',
      message: '上次恢复失败',
    });
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('加载失败时保留旧列表并给出错误', async () => {
    useSessionHistoryStore.setState({ sessions: [summary('old')] });
    mocks.listSessions.mockRejectedValueOnce(new Error('通道断开'));

    await useSessionHistoryStore.getState().loadSessions();

    const state = useSessionHistoryStore.getState();
    expect(state.sessions.map((item) => item.sessionId)).toEqual(['old']);
    expect(state.error).toBe('历史会话加载失败：通道断开');
    expect(state.loading).toBe(false);
  });
});

describe('选中会话与流水缓存', () => {
  it('先清空旧流水并进入加载态，完成后把流水缓存进 store', async () => {
    const request = deferred<SessionTranscript>();
    mocks.getTranscript.mockReturnValue(request.promise);
    useSessionHistoryStore.setState({
      transcript: transcript('old', '旧内容'),
      selectedSessionId: 'old',
    });

    const pending = useSessionHistoryStore.getState().selectSession('s1');

    let state = useSessionHistoryStore.getState();
    expect(state.selectedSessionId).toBe('s1');
    expect(state.transcript).toBeNull();
    expect(state.transcriptLoading).toBe(true);
    expect(state.error).toBeNull();

    request.resolve(transcript('s1', '新内容'));
    await pending;

    state = useSessionHistoryStore.getState();
    expect(state.transcript).toEqual(transcript('s1', '新内容'));
    expect(state.transcriptLoading).toBe(false);
  });

  it('关闭再打开抽屉时已加载的流水仍保留', async () => {
    const data = transcript('s1', '缓存内容');
    mocks.getTranscript.mockResolvedValue(data);
    mocks.listSessions.mockResolvedValue({
      sessions: [summary('s1')],
      activeSessionId: 's1',
      recoveryFailure: null,
    });

    await useSessionHistoryStore.getState().selectSession('s1');
    useSessionHistoryStore.getState().closeHistory();
    useSessionHistoryStore.getState().openHistory();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const state = useSessionHistoryStore.getState();
    expect(state.drawerOpen).toBe(true);
    expect(state.transcript).toEqual(data);
  });
});

describe('并发与过期响应', () => {
  it('过期成功响应不覆盖后选中的会话', async () => {
    const first = deferred<SessionTranscript>();
    const second = deferred<SessionTranscript>();
    mocks.getTranscript.mockImplementation((sessionId: string) =>
      sessionId === 'a' ? first.promise : second.promise,
    );

    const pendingA = useSessionHistoryStore.getState().selectSession('a');
    const pendingB = useSessionHistoryStore.getState().selectSession('b');

    second.resolve(transcript('b', 'B 的内容'));
    await pendingB;

    first.resolve(transcript('a', 'A 的内容'));
    await pendingA;

    const state = useSessionHistoryStore.getState();
    expect(state.selectedSessionId).toBe('b');
    expect(state.transcript).toEqual(transcript('b', 'B 的内容'));
    expect(state.transcriptLoading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('过期失败响应不污染后选中的会话', async () => {
    const first = deferred<SessionTranscript>();
    const second = deferred<SessionTranscript>();
    mocks.getTranscript.mockImplementation((sessionId: string) =>
      sessionId === 'a' ? first.promise : second.promise,
    );

    const pendingA = useSessionHistoryStore.getState().selectSession('a');
    const pendingB = useSessionHistoryStore.getState().selectSession('b');

    second.resolve(transcript('b', 'B 的内容'));
    await pendingB;

    first.reject(new Error('A 读取失败'));
    await pendingA;

    const state = useSessionHistoryStore.getState();
    expect(state.selectedSessionId).toBe('b');
    expect(state.transcript).toEqual(transcript('b', 'B 的内容'));
    expect(state.error).toBeNull();
  });
});

describe('新建会话', () => {
  it('切换活动会话、关闭抽屉、清空选中流水并刷新列表', async () => {
    const info: SessionInfo = {
      sessionId: 'new',
      status: 'idle',
      scope: { workspace: '/tmp/project', configSnapshot: {} },
      mode: 'build',
      todos: [],
    };
    mocks.createSession.mockResolvedValue(info);
    mocks.listSessions.mockResolvedValue({
      sessions: [summary('new')],
      activeSessionId: 'new',
      recoveryFailure: null,
    });
    useSessionHistoryStore.setState({
      drawerOpen: true,
      selectedSessionId: 'old',
      transcript: transcript('old', '旧内容'),
    });

    await useSessionHistoryStore.getState().createSession();

    const state = useSessionHistoryStore.getState();
    expect(mocks.newSession).toHaveBeenCalledWith('new', false);
    expect(state.activeSessionId).toBe('new');
    expect(state.drawerOpen).toBe(false);
    expect(state.selectedSessionId).toBeNull();
    expect(state.transcript).toBeNull();
    expect(state.creating).toBe(false);
    expect(mocks.listSessions).toHaveBeenCalledTimes(1);
  });

  it('新建失败时保留抽屉与选中态并给出错误', async () => {
    mocks.createSession.mockRejectedValueOnce(new Error('通道断开'));
    useSessionHistoryStore.setState({
      drawerOpen: true,
      selectedSessionId: 'old',
      transcript: transcript('old', '旧内容'),
    });

    await useSessionHistoryStore.getState().createSession();

    const state = useSessionHistoryStore.getState();
    expect(mocks.newSession).not.toHaveBeenCalled();
    expect(state.drawerOpen).toBe(true);
    expect(state.selectedSessionId).toBe('old');
    expect(state.transcript).toEqual(transcript('old', '旧内容'));
    expect(state.error).toBe('新建会话失败：通道断开');
    expect(state.creating).toBe(false);
  });
});
