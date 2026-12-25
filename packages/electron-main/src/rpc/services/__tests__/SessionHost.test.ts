/**
 * SessionHost 测试（镜像 src/rpc/services/SessionHost.ts）
 *
 * 用假会话工厂 + 假配置/项目来源，验证宿主适配职责：
 * 作用域快照、会话复用、确认桥接、取消收口与关闭。
 * 内核状态机本身由 agent-core 的 session 测试覆盖。
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  AppConfig,
  Logger,
  SessionEvent,
  SessionInfo,
  SessionStatus,
  VerificationSource,
} from '@code-agent/contracts';
import type {
  SessionLike,
  SessionMeta,
  SessionStore,
  RunResult,
  RunTraceSink,
  ToolConfirmRequest,
  ToolPolicy,
  AgentMode,
} from '@code-agent/agent-core';
import { SessionHost, type SessionCreateOptions } from '../SessionHost';
import type { ProjectMemoryReader } from '../../../project/projectMemory';
import type { VerificationPort } from '../../../project/verification';
import type { RunTraceReader } from '../../../store/trace';

class FakeLogger implements Logger {
  readonly logs: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];
  debug(message: string, context?: Record<string, unknown>): void {
    this.logs.push({ level: 'debug', message, context });
  }
  info(message: string, context?: Record<string, unknown>): void {
    this.logs.push({ level: 'info', message, context });
  }
  warn(message: string, context?: Record<string, unknown>): void {
    this.logs.push({ level: 'warn', message, context });
  }
  error(message: string, context?: Record<string, unknown>): void {
    this.logs.push({ level: 'error', message, context });
  }
}

const APP_CONFIG: AppConfig = {
  api: {
    apiKey: 'secret-key',
    baseUrl: 'http://fake',
    model: 'fake-model',
    temperature: 0.3,
    maxTokens: 1024,
  },
};

type Script = (session: FakeSession) => AsyncGenerator<SessionEvent, RunResult>;

class FakeSession implements SessionLike {
  readonly id: string;
  currentStatus: SessionStatus = 'idle';
  readonly info: SessionInfo;
  readonly messages: string[] = [];
  aborted = false;
  closed = false;
  confirmResult: boolean | undefined;
  /** 中断等待者：假脚本用它模拟内核「取消时不再等待确认」 */
  private abortWaiters = new Set<() => void>();
  script: Script = async function* () {
    return { runId: 'run-1', outcome: { status: 'completed', steps: 1 } };
  };

  constructor(readonly options: SessionCreateOptions, id = 's-fake') {
    this.id = id;
    this.info = {
      sessionId: this.id,
      status: 'idle',
      scope: options.scope,
      mode: 'build',
      todos: [],
    };
  }

  /** 注册中断回调；已中断时同步触发 */
  onAbort(cb: () => void): void {
    if (this.aborted) {
      cb();
      return;
    }
    this.abortWaiters.add(cb);
  }

  startRun(input: string): AsyncGenerator<SessionEvent, RunResult> {
    this.messages.push(input);
    this.currentStatus = 'running';
    return this.script(this);
  }

  abort(): void {
    this.aborted = true;
    this.currentStatus = 'idle';
    for (const cb of this.abortWaiters) cb();
    this.abortWaiters.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.currentStatus = 'closed';
  }

  /** 模式切换：假会话只记录，宿主层只做转发（真实校验在内核） */
  async setMode(mode: SessionInfo['mode']): Promise<SessionInfo> {
    this.info.mode = mode;
    return this.getSessionInfo();
  }

  getSessionInfo(): SessionInfo {
    return { ...this.info, status: this.currentStatus };
  }
}

function createHarness(
  scriptFor?: (session: FakeSession) => Script,
  readProjectMemory?: ProjectMemoryReader,
  verification?: VerificationPort,
  toolPolicy?: ToolPolicy,
  modeDeps?: { defaultMode?: () => AgentMode; onModeChanged?: (mode: AgentMode) => void },
) {
  const config = { value: structuredClone(APP_CONFIG) };
  const project = { projectPath: '/tmp/project' as string | null };
  const logger = new FakeLogger();
  const sessions: FakeSession[] = [];
  const host = new SessionHost({
    config: { getCached: () => config.value },
    project,
    logger,
    readProjectMemory: readProjectMemory ?? (async () => undefined),
    ...(verification ? { verification } : {}),
    ...(toolPolicy ? { toolPolicy } : {}),
    ...(modeDeps?.defaultMode ? { defaultMode: modeDeps.defaultMode } : {}),
    ...(modeDeps?.onModeChanged ? { onModeChanged: modeDeps.onModeChanged } : {}),
    createSession: async (options) => {
      const session = new FakeSession(options);
      if (scriptFor) session.script = scriptFor(session);
      sessions.push(session);
      return session;
    },
  });
  return { host, config, project, logger, sessions };
}

function stamped(event: SessionEvent): SessionEvent {
  return event;
}

async function collect(gen: AsyncGenerator<SessionEvent, RunResult>) {
  const events: SessionEvent[] = [];
  let next = await gen.next();
  while (!next.done) {
    events.push(next.value);
    next = await gen.next();
  }
  return { events, result: next.value };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const TOOL_CALL = { id: 'call-1', name: 'write_file', arguments: { path: 'a.txt' } };

/** 确认脚本：先发 confirm 事件（宿主据此登记归属），再调用内核确认端口 */
const confirmScript = (session: FakeSession): Script =>
  async function* () {
    yield stamped({
      type: 'tool_call_confirm',
      data: { toolCallId: TOOL_CALL.id, toolName: TOOL_CALL.name, arguments: TOOL_CALL.arguments },
      sessionId: session.id,
      runId: 'run-1',
    });
    const request: ToolConfirmRequest = {
      sessionId: session.id,
      runId: 'run-1',
      toolCall: TOOL_CALL,
    };
    // 真实内核在 run 信号触发时用 raceAbort 收口确认；假脚本用 onAbort 模拟
    const aborted = new Promise<boolean>((resolve) => session.onAbort(() => resolve(false)));
    session.confirmResult = await Promise.race([
      session.options.ports.confirm(request),
      aborted,
    ]);
    yield stamped({
      type: 'text_delta',
      data: { delta: String(session.confirmResult), step: 1, attempt: 1 },
      sessionId: session.id,
      runId: 'run-1',
    });
    return { runId: 'run-1', outcome: { status: 'completed', steps: 1 } };
  };

describe('SessionHost 会话创建', () => {
  it('init 创建会话：作用域快照含工作区与模型，不含 apiKey', async () => {
    const h = createHarness();
    await h.host.init();

    expect(h.sessions).toHaveLength(1);
    const options = h.sessions[0].options;
    expect(options.scope.workspace).toBe('/tmp/project');
    expect(options.scope.configSnapshot).toMatchObject({ model: 'fake-model', maxTokens: 1024 });
    expect(options.scope.configSnapshot).not.toHaveProperty('apiKey');
    // Agent 配置本身仍需要凭据（不落盘）
    expect(options.config.apiKey).toBe('secret-key');

    const info = h.host.getSessionInfo();
    expect(info).toEqual({
      sessionId: 's-fake',
      status: 'idle',
      scope: options.scope,
      mode: 'build',
      todos: [],
    });
    expect(h.host.sessionId).toBe('s-fake');
    expect(h.host.currentStatus).toBe('idle');
  });

  it('切模式仅转发到内核，返回切换后的会话信息', async () => {
    const h = createHarness();
    await h.host.init();

    const info = await h.host.setMode('plan');

    expect(info.mode).toBe('plan');
    expect(h.sessions[0].info.mode).toBe('plan');
  });

  it('切模式成功后通知宿主更新偏好', async () => {
    const onModeChanged = vi.fn();
    const h = createHarness(undefined, undefined, undefined, undefined, { onModeChanged });
    await h.host.init();

    await h.host.setMode('plan');

    expect(onModeChanged).toHaveBeenCalledWith('plan');
  });

  it('新建会话沿用偏好里的默认模式', async () => {
    const h = createHarness(undefined, undefined, undefined, undefined, {
      defaultMode: () => 'plan',
    });
    await h.host.init();

    const info = await h.host.newSession();

    expect(h.sessions.at(-1)?.options.mode).toBe('plan');
    // 假会话固定返回 build，这里只断言宿主把偏好传给了工厂
    expect(info.sessionId).toBeTruthy();
  });

  it('未注入偏好时不传 mode，由内核按 build 处理', async () => {
    const h = createHarness();
    await h.host.init();

    expect(h.sessions[0].options.mode).toBeUndefined();
  });

  it('新会话把 AGENTS.md 读入 scope.projectMemory', async () => {
    const h = createHarness(undefined, async () => ({
      sourcePath: 'AGENTS.md',
      content: '- 统一用 pnpm',
    }));
    await h.host.init();

    expect(h.sessions[0].options.scope.projectMemory).toEqual({
      sourcePath: 'AGENTS.md',
      content: '- 统一用 pnpm',
    });
  });

  it('项目记忆读取失败不阻断建会话，仅记录告警', async () => {
    const h = createHarness(undefined, async () => {
      throw new Error('EACCES: permission denied');
    });
    await h.host.init();

    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].options.scope.projectMemory).toBeUndefined();
    expect(h.logger.logs.some((log) => log.level === 'warn')).toBe(true);
  });

  it('项目路径缺省时使用进程工作目录', async () => {
    const h = createHarness();
    h.project.projectPath = null;
    await h.host.init();

    expect(h.sessions[0].options.scope.workspace).toBe(process.cwd());
  });

  it('权限策略注入到会话 ports；缺省时不注入', async () => {
    const policy: ToolPolicy = { decide: () => 'ask' };
    const h = createHarness(undefined, undefined, undefined, policy);
    await h.host.init();

    expect(h.sessions[0].options.ports.toolPolicy).toBe(policy);

    const withoutPolicy = createHarness();
    await withoutPolicy.host.init();
    expect(withoutPolicy.sessions[0].options.ports.toolPolicy).toBeUndefined();
  });

  it('配置与项目路径变更不重建会话（scope 创建后固定）', async () => {
    const h = createHarness();
    await h.host.init();

    h.config.value = { api: { ...h.config.value.api, model: 'another-model', apiKey: 'other-key' } };
    h.project.projectPath = '/tmp/another';
    await collect(h.host.send('hello'));

    expect(h.sessions).toHaveLength(1);
    expect(h.host.getSessionInfo().scope.workspace).toBe('/tmp/project');
    expect(h.host.getSessionInfo().scope.configSnapshot).toMatchObject({ model: 'fake-model' });
  });

  it('send 透传内核事件与终局结果', async () => {
    const h = createHarness((session) => async function* () {
      yield stamped({
        type: 'text_delta',
        data: { delta: 'hi', step: 1, attempt: 1 },
        sessionId: session.id,
        runId: 'run-1',
      });
      return { runId: 'run-1', outcome: { status: 'finished', steps: 2, summary: 'done' } };
    });
    await h.host.init();

    const { events, result } = await collect(h.host.send('hello'));
    expect(events).toHaveLength(1);
    expect(events[0].sessionId).toBe('s-fake');
    expect(result).toEqual({
      runId: 'run-1',
      outcome: { status: 'finished', steps: 2, summary: 'done' },
    });
    expect(h.sessions[0].messages).toEqual(['hello']);
  });

  it('连续两轮复用同一会话，输入按序累积且工厂只调用一次', async () => {
    const h = createHarness((session) => async function* () {
      yield stamped({
        type: 'text_delta',
        data: { delta: session.currentStatus, step: 1, attempt: 1 },
        sessionId: session.id,
        runId: 'run-1',
      });
      session.currentStatus = 'idle';
      return { runId: 'run-1', outcome: { status: 'completed', steps: 1 } };
    });
    await h.host.init();

    await collect(h.host.send('第一轮'));
    await collect(h.host.send('第二轮'));

    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].messages).toEqual(['第一轮', '第二轮']);
    expect(h.host.getSessionInfo().status).toBe('idle');
  });
});

describe('SessionHost 确认桥接', () => {
  it('confirm(true) 放行挂起的确认并继续事件流', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    const gen = h.host.send('go');
    const pending = gen.next();
    await tick();

    h.host.confirm(TOOL_CALL.id, true);
    const next = await pending;
    expect(next.done).toBe(false);
    await collect(gen);
    expect(h.sessions[0].confirmResult).toBe(true);
  });

  it('confirm(false) 拒绝挂起的确认', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    const gen = h.host.send('go');
    const pending = gen.next();
    await tick();

    h.host.confirm(TOOL_CALL.id, false);
    await pending;
    await collect(gen);
    expect(h.sessions[0].confirmResult).toBe(false);
  });

  it('未知 id 直接丢弃，不跨轮暂存', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    expect(() => h.host.confirm('unknown-id', true)).not.toThrow();
    expect(
      h.logger.logs.some((log) => log.message === '未知确认目标，已丢弃'),
    ).toBe(true);

    const gen = h.host.send('go');
    const pending = gen.next();
    await tick();

    h.host.confirm(TOOL_CALL.id, true);
    h.host.confirm(TOOL_CALL.id, false);
    await pending;
    await collect(gen);
    expect(h.sessions[0].confirmResult).toBe(true);
  });

  it('决议早于待决登记到达时被暂存，登记时立即消费', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    const gen = h.host.send('go');
    // 先拿到 confirm 事件（宿主已登记归属），但内核尚未调用确认端口
    const first = await gen.next();
    expect((first.value as SessionEvent).type).toBe('tool_call_confirm');

    // 模拟事件帧与 RPC 决议两条通道的乱序：决议先到，内核尚未登记
    h.host.confirm(TOOL_CALL.id, true);
    expect(
      h.logger.logs.some((log) => log.message === '确认决议早到，暂存等待登记'),
    ).toBe(true);

    const { events } = await collect(gen);
    expect(h.sessions[0].confirmResult).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === 'text_delta' && (event.data as { delta: string }).delta === 'true',
      ),
    ).toBe(true);
    expect(
      h.logger.logs.some((log) => log.message === '消费早到确认决议'),
    ).toBe(true);
  });

  it('早到决议超过 TTL 未被消费则丢弃，后续登记按正常流程等待', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness((session) => confirmScript(session));
      await h.host.init();

      const gen = h.host.send('go');
      await gen.next(); // tool_call_confirm
      h.host.confirm(TOOL_CALL.id, true);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(
        h.logger.logs.some((log) => log.message === '早到确认决议过期，已丢弃'),
      ).toBe(true);

      const pending = gen.next();
      await vi.advanceTimersByTimeAsync(0);

      // 早到决议已过期；此刻投递的 false 才是本次等待的有效决议
      h.host.confirm(TOOL_CALL.id, false);
      await pending;
      await collect(gen);
      expect(h.sessions[0].confirmResult).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Run 结束清理早到决议，不跨轮命中', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    // 第一轮：确认后正常结束
    const first = h.host.send('go');
    await first.next(); // tool_call_confirm
    h.host.confirm(TOOL_CALL.id, true);
    await collect(first);
    expect(h.sessions[0].confirmResult).toBe(true);

    // 轮次结束后再投递同 id：归属已清理，直接丢弃
    h.host.confirm(TOOL_CALL.id, true);
    expect(
      h.logger.logs.some((log) => log.message === '未知确认目标，已丢弃'),
    ).toBe(true);

    // 第二轮：同 id 的旧决议不得命中，必须等待新的决议
    const second = h.host.send('go again');
    await second.next(); // tool_call_confirm
    h.host.confirm(TOOL_CALL.id, false);
    await collect(second);
    expect(h.sessions[0].confirmResult).toBe(false);
  });

  it('abort 时中断会话并把待决确认按拒绝收口', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    const gen = h.host.send('go');
    const pending = gen.next();
    await tick();

    h.host.abort();
    await pending;
    await collect(gen);

    expect(h.sessions[0].aborted).toBe(true);
    expect(h.sessions[0].confirmResult).toBe(false);
  });

  it('消费方强制 return 时清理待决确认', async () => {
    const h = createHarness((session) => confirmScript(session));
    await h.host.init();

    const gen = h.host.send('go');
    const pending = gen.next();
    await tick();

    // 与 RPC 取消顺序一致：先 return 包装器，再触发 abort 钩子解除挂起
    const returned = gen.return({ runId: 'run-1', outcome: { status: 'aborted' } });
    h.host.abort();
    // 已挂起的 next() 会先拿到解除挂起后的那一帧，随后包装器才处理 return
    await expect(pending).resolves.toMatchObject({ done: false });
    await expect(returned).resolves.toMatchObject({ done: true });
    expect(h.sessions[0].confirmResult).toBe(false);
  });
});

describe('SessionHost 生命周期', () => {
  it('close 关闭会话且幂等', async () => {
    const h = createHarness();
    await h.host.init();

    await h.host.close();
    expect(h.sessions[0].closed).toBe(true);
    expect(h.host.currentStatus).toBe('closed');

    await h.host.close();
    expect(h.sessions).toHaveLength(1);
  });

  it('未初始化时调用 send / getSessionInfo 报错', () => {
    const h = createHarness();
    expect(() => h.host.send('hello')).toThrow('会话尚未初始化');
    expect(() => h.host.getSessionInfo()).toThrow('会话尚未初始化');
  });

  it('recover 中止孤儿轮次并等待回到 idle', async () => {
    const h = createHarness((session) => async function* () {
      await new Promise<void>((resolve) => session.onAbort(resolve));
      return { runId: 'run-1', outcome: { status: 'interrupted' } };
    });
    await h.host.init();

    // 模拟渲染进程失联：轮次已开始，但生成器无人消费
    void h.host.send('go');
    expect(h.host.currentStatus).toBe('running');

    await h.host.recover();

    expect(h.sessions[0].aborted).toBe(true);
    expect(h.host.currentStatus).toBe('idle');
  });

  it('recover 在 idle / closed 时是 no-op', async () => {
    const h = createHarness();
    await h.host.init();

    await h.host.recover();
    expect(h.sessions[0].aborted).toBe(false);

    await h.host.close();
    await h.host.recover();
    expect(h.host.currentStatus).toBe('closed');
  });

  it('创建失败后允许重试', async () => {
    let attempt = 0;
    const logger = new FakeLogger();
    const host = new SessionHost({
      config: { getCached: () => structuredClone(APP_CONFIG) },
      project: { projectPath: '/tmp/project' },
      logger,
      createSession: async (options) => {
        attempt++;
        if (attempt === 1) throw new Error('boom');
        return new FakeSession(options);
      },
    });

    await expect(host.init()).rejects.toThrow('boom');
    await expect(host.init()).resolves.toBeUndefined();
    expect(attempt).toBe(2);
  });
});

function makeMeta(
  id: string,
  createdAt: number,
  status: SessionStatus = 'idle',
): SessionMeta {
  return {
    id,
    scope: { workspace: '/tmp/project', configSnapshot: { model: 'fake-model' } },
    status,
    createdAt,
    updatedAt: createdAt,
    runCount: 0,
  };
}

function storeWith(metas: SessionMeta[]): SessionStore {
  return { list: async () => metas } as unknown as SessionStore;
}

function createRecoveryHarness(options: {
  metas?: SessionMeta[];
  listError?: Error;
  loadError?: Error;
}) {
  const logger = new FakeLogger();
  const created: FakeSession[] = [];
  const loaded: Array<{ id: string; options: SessionCreateOptions }> = [];
  const host = new SessionHost({
    config: { getCached: () => structuredClone(APP_CONFIG) },
    project: { projectPath: '/tmp/project' },
    logger,
    store: options.listError
      ? ({ list: async () => { throw options.listError; } } as unknown as SessionStore)
      : storeWith(options.metas ?? []),
    createSession: async (sessionOptions) => {
      const session = new FakeSession(sessionOptions);
      created.push(session);
      return session;
    },
    loadSession: async (id, sessionOptions) => {
      loaded.push({ id, options: sessionOptions });
      if (options.loadError) throw options.loadError;
      return new FakeSession(sessionOptions, id);
    },
  });
  return { host, logger, created, loaded };
}

describe('SessionHost 启动恢复', () => {
  it('恢复最近一个未关闭会话，不新建', async () => {
    const h = createRecoveryHarness({
      metas: [
        makeMeta('s-old', 1),
        makeMeta('s-closed', 3, 'closed'),
        makeMeta('s-new', 2),
      ],
    });

    await h.host.init();

    expect(h.loaded.map((entry) => entry.id)).toEqual(['s-new']);
    expect(h.created).toHaveLength(0);
    expect(h.host.sessionId).toBe('s-new');
    expect(h.host.getRecoveryFailure()).toBeNull();
    expect(
      h.logger.logs.some((log) => log.level === 'info' && log.message === '会话已恢复'),
    ).toBe(true);
  });

  it('全部会话已关闭：不恢复只读会话，直接新建', async () => {
    const h = createRecoveryHarness({
      metas: [makeMeta('s-closed', 1, 'closed')],
    });

    await h.host.init();

    expect(h.loaded).toHaveLength(0);
    expect(h.created).toHaveLength(1);
    expect(h.host.getRecoveryFailure()).toBeNull();
  });

  it('恢复失败：回退新建，记录失败信息并输出 warn，不阻断 init', async () => {
    const h = createRecoveryHarness({
      metas: [makeMeta('s-broken', 1)],
      loadError: new Error('meta 损坏'),
    });

    await expect(h.host.init()).resolves.toBeUndefined();

    expect(h.created).toHaveLength(1);
    expect(h.host.getRecoveryFailure()).toEqual({
      sessionId: 's-broken',
      message: 'meta 损坏',
    });
    expect(
      h.logger.logs.some(
        (log) => log.level === 'warn' && log.message === '会话恢复失败，回退为新会话',
      ),
    ).toBe(true);
  });

  it('会话列表读取失败：同样回退新建，失败信息不绑定具体会话', async () => {
    const h = createRecoveryHarness({ listError: new Error('list boom') });

    await expect(h.host.init()).resolves.toBeUndefined();

    expect(h.created).toHaveLength(1);
    expect(h.host.getRecoveryFailure()).toEqual({
      sessionId: null,
      message: 'list boom',
    });
    expect(
      h.logger.logs.some(
        (log) => log.level === 'warn' && log.message === '会话列表读取失败，回退为新会话',
      ),
    ).toBe(true);
  });
});

describe('SessionHost 历史列表与流水', () => {
  it('listSessions 按 updatedAt 倒序返回摘要，并带出恢复失败信息', async () => {
    const h = createRecoveryHarness({
      metas: [
        { ...makeMeta('s-old', 1), updatedAt: 10 },
        makeMeta('s-broken', 3),
        { ...makeMeta('s-new', 2), updatedAt: 20, runCount: 4 },
      ],
      loadError: new Error('meta 损坏'),
    });
    await h.host.init();

    const result = await h.host.listSessions();

    expect(result.activeSessionId).toBe('s-fake');
    expect(result.recoveryFailure).toEqual({ sessionId: 's-broken', message: 'meta 损坏' });
    expect(result.sessions.map((session) => session.sessionId)).toEqual([
      's-new',
      's-old',
      's-broken',
    ]);
    expect(result.sessions[0]).toMatchObject({
      workspace: '/tmp/project',
      model: 'fake-model',
      runCount: 4,
    });
  });

  it('getTranscript 只保留用户与助手文本，跳过工具与空消息', async () => {
    const host = new SessionHost({
      config: { getCached: () => structuredClone(APP_CONFIG) },
      project: { projectPath: '/tmp/project' },
      logger: new FakeLogger(),
      store: {
        list: async () => [],
        load: async () => ({
          meta: makeMeta('s-1', 1, 'closed'),
          runs: [
            {
              runId: 'r1',
              messages: [
                { role: 'user', content: '你好' },
                { role: 'tool', content: 'tool output' },
                { role: 'assistant', content: '你好，我是助手' },
                { role: 'assistant', content: '' },
              ],
            },
            {
              runId: 'r2',
              messages: [
                { role: 'user', content: '第二轮' },
                { role: 'assistant', content: '回答' },
              ],
            },
          ],
          summaries: [],
        }),
      } as unknown as SessionStore,
    });

    await expect(host.getTranscript('s-1')).resolves.toEqual({
      sessionId: 's-1',
      status: 'closed',
      messages: [
        { id: 'r1:m1', role: 'user', text: '你好' },
        { id: 'r1:m3', role: 'assistant', text: '你好，我是助手' },
        { id: 'r2:m1', role: 'user', text: '第二轮' },
        { id: 'r2:m2', role: 'assistant', text: '回答' },
      ],
    });
  });

  it('newSession 新建并切换活动会话，旧会话被 abort', async () => {
    const sessions: FakeSession[] = [];
    let seq = 0;
    const host = new SessionHost({
      config: { getCached: () => structuredClone(APP_CONFIG) },
      project: { projectPath: '/tmp/project' },
      logger: new FakeLogger(),
      createSession: async (options) => {
        const session = new FakeSession(options, `s-${++seq}`);
        sessions.push(session);
        return session;
      },
    });
    await host.init();

    await expect(host.newSession()).resolves.toMatchObject({ sessionId: 's-2' });

    expect(host.sessionId).toBe('s-2');
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.aborted).toBe(true);
  });
});

describe('SessionHost ask_user 绑定', () => {
  it('绑定后的回调写入会话 ports', async () => {
    const h = createHarness();
    const handler = async () => ({ selected: ['Vitest'] });
    h.host.setAskUserHandler(handler);
    await h.host.init();

    const ports = h.sessions[0]!.options.ports;
    expect(ports.askUser).toBe(handler);
    await expect(ports.askUser!({ question: '选哪个？' })).resolves.toEqual({
      selected: ['Vitest'],
    });
  });

  it('未绑定时不提供 askUser 端口（内核降级）', async () => {
    const h = createHarness();
    await h.host.init();

    expect(h.sessions[0]!.options.ports.askUser).toBeUndefined();
  });
});

describe('SessionHost 验证路径', () => {
  it('getVerificationSetup 以当前工作区探测，不触发建会话', async () => {
    const getSetup = vi.fn(async (workspace: string) => ({
      status: 'none' as const,
      suggestions: [],
      workspace,
    }));
    const h = createHarness(undefined, undefined, {
      getSetup,
      confirm: vi.fn(),
      readCommand: vi.fn(async () => undefined),
    });

    await expect(h.host.getVerificationSetup()).resolves.toMatchObject({
      status: 'none',
      workspace: '/tmp/project',
    });
    expect(getSetup).toHaveBeenCalledWith('/tmp/project');
    expect(h.sessions).toHaveLength(0);
  });

  it('confirmVerification 透传命令与来源，返回落盘结果', async () => {
    const confirm = vi.fn(
      async (_workspace: string, command: string, source?: VerificationSource) => ({
        version: 1 as const,
        command,
        source: source ?? ('manual' as const),
        confirmedAt: 1_700_000_000_000,
      }),
    );
    const h = createHarness(undefined, undefined, {
      getSetup: vi.fn(),
      confirm,
      readCommand: vi.fn(async () => undefined),
    });

    await expect(h.host.confirmVerification('pnpm check', 'memory')).resolves.toMatchObject({
      command: 'pnpm check',
      source: 'memory',
    });
    expect(confirm).toHaveBeenCalledWith('/tmp/project', 'pnpm check', 'memory');
  });

  it('建会话把已确认命令写入 scope，供内核判定本轮验证', async () => {
    const readCommand = vi.fn(async () => 'pnpm test');
    const h = createHarness(undefined, undefined, {
      getSetup: vi.fn(),
      confirm: vi.fn(),
      readCommand,
    });

    await h.host.init();

    expect(readCommand).toHaveBeenCalledWith('/tmp/project');
    expect(h.sessions[0]!.options.scope.verificationCommand).toBe('pnpm test');
  });

  it('未配置验证命令时 scope 不带该字段', async () => {
    const h = createHarness(undefined, undefined, {
      getSetup: vi.fn(),
      confirm: vi.fn(),
      readCommand: vi.fn(async () => undefined),
    });

    await h.host.init();

    expect(h.sessions[0]!.options.scope).not.toHaveProperty('verificationCommand');
  });

  it('读取验证命令失败只告警，不阻断建会话', async () => {
    const h = createHarness(undefined, undefined, {
      getSetup: vi.fn(),
      confirm: vi.fn(),
      readCommand: vi.fn(async () => {
        throw new Error('EACCES');
      }),
    });

    await expect(h.host.init()).resolves.toBeUndefined();

    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.options.scope.verificationCommand).toBeUndefined();
    expect(
      h.logger.logs.some(
        (log) => log.level === 'warn' && log.message === '读取验证命令失败，已跳过',
      ),
    ).toBe(true);
  });
});

describe('SessionHost 运行轨迹', () => {
  const makeHost = (
    extra: { runTrace?: RunTraceReader; traceSink?: RunTraceSink } = {},
  ) => {
    const sessions: FakeSession[] = [];
    const host = new SessionHost({
      config: { getCached: () => structuredClone(APP_CONFIG) },
      project: { projectPath: '/tmp/project' },
      logger: new FakeLogger(),
      readProjectMemory: async () => undefined,
      createSession: async (options) => {
        const session = new FakeSession(options);
        sessions.push(session);
        return session;
      },
      ...extra,
    });
    return { host, sessions };
  };

  it('装配轨迹读取器时透传 sessionId / runId 并返回结果', async () => {
    const read = vi.fn(async (input: { sessionId: string; runId: string }) => ({
      ...input,
      status: 'complete' as const,
      entries: [{ type: 'run_start' as const, at: 1000, index: 1 }],
    }));
    const h = makeHost({ runTrace: { read } });

    await expect(h.host.getRunTrace('s-1', 'r-1')).resolves.toMatchObject({
      sessionId: 's-1',
      runId: 'r-1',
      status: 'complete',
    });
    expect(read).toHaveBeenCalledWith({ sessionId: 's-1', runId: 'r-1' });
  });

  it('未装配读取器：按 missing 处理，不抛错', async () => {
    const h = makeHost();

    await expect(h.host.getRunTrace('s-1', 'r-1')).resolves.toEqual({
      sessionId: 's-1',
      runId: 'r-1',
      status: 'missing',
      entries: [],
    });
  });

  it('轨迹端口注入内核 ports，供 Session 逐事件投影', async () => {
    const sink = { record: vi.fn() };
    const h = makeHost({ traceSink: sink });

    await h.host.init();

    expect(h.sessions[0]!.options.ports.trace).toBe(sink);
  });
});
