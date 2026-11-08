/**
 * 会话宿主：electron 主进程侧的会话适配
 *
 * 职责边界（见 openspec/changes/004-session-host/design.md D2）：
 * - 会话内核（状态机 / Run 编排 / 流水记账）全部在 agent-core 的 Session；
 * - 本类只做三件事：把宿主的配置/工作区快照成 SessionScope、桥接工具确认、
 *   维护待决确认表并把 UI 决议送回内核。
 *
 * 与旧 ChatSession 的差异：
 * - 配置 / 项目路径变更**不会**重建会话（scope 创建后固定，新配置在下一个会话生效）；
 * - 忙锁与终局完整性由内核保证，宿主不再维护 busy / dirty 状态。
 */

import type {
  AgentConfig,
  AppConfig,
  Logger,
  RecoveryFailure,
  SessionEvent,
  SessionInfo,
  SessionId,
  SessionListResult,
  SessionStatus,
  SessionSummary,
  SessionTranscript,
  TranscriptMessage,
  UserInputCallback,
} from '@code-agent/contracts';
import {
  InMemorySessionStore,
  Session,
  defaultIdFactory,
  systemClock,
} from '@code-agent/agent-core';
import type {
  SessionLike,
  SessionMeta,
  SessionPorts,
  SessionScope,
  SessionStore,
  ToolConfirmRequest,
  RunResult,
} from '@code-agent/agent-core';

/** 配置来源（ConfigServiceImpl 结构满足） */
export interface ConfigSource {
  getCached(): AppConfig;
}

/** 项目来源（WorkspaceState 结构满足） */
export interface ProjectSource {
  readonly projectPath: string | null;
}

/** 会话创建选项（与 agent-core SessionOptions 同构） */
export interface SessionCreateOptions {
  config: AgentConfig;
  scope: SessionScope;
  ports: SessionPorts;
}

/** 会话工厂：默认创建真实内核 Session，测试可注入替身 */
export type SessionFactory = (options: SessionCreateOptions) => Promise<SessionLike>;

/** 会话恢复工厂：默认从磁盘 store 加载，测试可注入替身 */
export type SessionLoader = (
  sessionId: SessionId,
  options: SessionCreateOptions,
) => Promise<SessionLike>;

/** 启动恢复失败的可观测信息（契约定义，随历史列表返回） */
export type { RecoveryFailure } from '@code-agent/contracts';

export interface SessionHostDeps {
  config: ConfigSource;
  project: ProjectSource;
  logger: Logger;
  /** 会话存储：组合根注入磁盘实现；缺省内存实现，便于单测 */
  store?: SessionStore;
  createSession?: SessionFactory;
  loadSession?: SessionLoader;
}

/** 待决确认：完整键与决议函数 */
interface PendingConfirm {
  request: ToolConfirmRequest;
  resolve: (ok: boolean) => void;
}

/** 确认决议键：sessionId:runId:toolCallId */
function confirmKey(request: ToolConfirmRequest): string {
  return `${request.sessionId}:${request.runId}:${request.toolCall.id}`;
}

export class SessionHost {
  private session: SessionLike | null = null;
  private sessionPromise: Promise<SessionLike> | null = null;
  private readonly store: SessionStore;
  private readonly createSession: SessionFactory;
  private readonly loadSession: SessionLoader;
  private readonly pendingConfirms = new Map<string, PendingConfirm>();
  /** 最近一次启动恢复失败；成功恢复或新建后保持上次失败记录供 UI 查询 */
  private recoveryFailure: RecoveryFailure | null = null;
  /** ask_user 端口；由 ChatServiceImpl 构造时绑定（问答待决表在服务层） */
  private askUserHandler: UserInputCallback | null = null;

  constructor(private readonly deps: SessionHostDeps) {
    this.store = deps.store ?? new InMemorySessionStore();
    this.createSession = deps.createSession ?? ((options) => Session.create(options));
    this.loadSession =
      deps.loadSession ?? ((sessionId, options) => Session.load(sessionId, options));
  }

  /** 绑定用户输入端口；必须在 init 前调用，端口在会话创建时固化 */
  setAskUserHandler(handler: UserInputCallback | null): void {
    this.askUserHandler = handler;
  }

  /**
   * 预热会话：优先恢复最近一个未关闭会话，否则新建
   *
   * 恢复失败（列表不可读 / 目标会话损坏）只记录 warn 并回退新建，
   * 不阻断应用启动；失败信息通过 `getRecoveryFailure()` 暴露。
   */
  async init(): Promise<void> {
    if (await this.tryRestore()) return;
    await this.ensureSession();
  }

  /** 最近一次启动恢复失败；未发生失败或已成功恢复时为 null */
  getRecoveryFailure(): RecoveryFailure | null {
    return this.recoveryFailure;
  }

  /** 开始一轮；忙锁 / closed 由内核抛错，本层不吞 */
  send(message: string): AsyncGenerator<SessionEvent, RunResult> {
    // 同步取会话并同步占锁：未初始化 / 忙锁都在调用点立即抛错，便于 RPC 层映射业务码。
    // 注意不能把 startRun 放进 async 生成器体内，否则异常会推迟到首次 next()，
    // 变成协议层 RPC_HANDLER_ERROR，绕过 ChatService 的 chat.BUSY / chat.CLOSED 翻译。
    const session = this.requireSession();
    return this.run(session.startRun(message));
  }

  /** UI 决议：按 toolCallId 命中当前待决项，first-wins，未知 id 静默忽略 */
  confirm(toolCallId: string, ok: boolean): void {
    for (const [key, pending] of this.pendingConfirms) {
      if (pending.request.toolCall.id !== toolCallId) continue;
      this.pendingConfirms.delete(key);
      this.deps.logger.info('确认决议', {
        key,
        tool: pending.request.toolCall.name,
        ok,
      });
      pending.resolve(ok);
      return;
    }
    this.deps.logger.warn('确认决议未命中（未知或已过期）', { toolCallId, ok });
  }

  /** 取消当前轮：先解除确认等待，再让内核在检查点停止 */
  abort(): void {
    this.session?.abort();
    this.settleConfirms(false);
  }

  /** 关闭会话（终态只读）；幂等 */
  async close(): Promise<void> {
    this.settleConfirms(false);
    await this.session?.close();
  }

  getSessionInfo(): SessionInfo {
    return this.requireSession().getSessionInfo();
  }

  /**
   * 历史列表
   *
   * 恢复失败信息随列表一起返回（不新增独立 RPC），渲染侧在历史面板提示。
   */
  async listSessions(): Promise<SessionListResult> {
    const metas = await this.store.list();
    const sessions: SessionSummary[] = metas
      .map((meta) => {
        const model = meta.scope.configSnapshot.model;
        return {
          sessionId: meta.id,
          status: meta.status,
          workspace: meta.scope.workspace,
          ...(typeof model === 'string' ? { model } : {}),
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          runCount: meta.runCount,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    return {
      sessions,
      activeSessionId: this.sessionId,
      recoveryFailure: this.recoveryFailure,
    };
  }

  /** 读取指定会话的只读流水；不切换当前活动会话 */
  async getTranscript(sessionId: SessionId): Promise<SessionTranscript> {
    const loaded = await this.store.load(sessionId);
    const messages: TranscriptMessage[] = [];
    for (const run of loaded.runs) {
      run.messages.forEach((message, index) => {
        if (message.role !== 'user' && message.role !== 'assistant') return;
        if (!message.content) return;
        messages.push({
          // 与落盘稳定 id（`<runId>:m<序号>`，从 1 起）保持一致
          id: `${run.runId}:m${index + 1}`,
          role: message.role,
          text: message.content,
        });
      });
    }
    return { sessionId, status: loaded.meta.status, messages };
  }

  /** 新建并切换活动会话；旧会话保持原状态（不强制关闭） */
  async newSession(): Promise<SessionInfo> {
    this.abort();
    const session = await this.createFromSnapshot();
    this.session = session;
    this.sessionPromise = null;
    return session.getSessionInfo();
  }

  get currentStatus(): SessionStatus | null {
    return this.session?.currentStatus ?? null;
  }

  get sessionId(): SessionId | null {
    return this.session?.id ?? null;
  }

  /** 包装内核生成器：外部强制 return（RPC 取消）时驱动内核走中断收口 */
  private async *run(
    inner: AsyncGenerator<SessionEvent, RunResult>,
  ): AsyncGenerator<SessionEvent, RunResult> {
    try {
      while (true) {
        const next = await inner.next();
        if (next.done) return next.value;
        yield next.value;
      }
    } finally {
      this.settleConfirms(false);
      void inner.return(undefined as unknown as RunResult).catch(() => {});
    }
  }

  /** 惰性创建会话；失败后允许下次重试 */
  private async ensureSession(): Promise<SessionLike> {
    if (this.session) return this.session;
    if (!this.sessionPromise) {
      this.sessionPromise = this.createFromSnapshot().catch((err: unknown) => {
        this.sessionPromise = null;
        throw err;
      });
    }
    this.session = await this.sessionPromise;
    return this.session;
  }

  /**
   * 尝试恢复最近一个未关闭会话
   *
   * 已关闭的会话保持只读、不自动恢复，避免启动后无法继续对话；
   * 恢复失败只记录并返回 false，由调用方回退新建。
   */
  private async tryRestore(): Promise<boolean> {
    if (this.session) return true;

    let metas: SessionMeta[];
    try {
      metas = await this.store.list();
    } catch (err) {
      this.recordRecoveryFailure(null, err);
      this.deps.logger.warn('会话列表读取失败，回退为新会话', {
        error: errorMessage(err),
      });
      return false;
    }

    const candidate = [...metas]
      .sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      )
      .filter((meta) => meta.status !== 'closed')
      .at(-1);
    if (!candidate) return false;

    try {
      const session = await this.loadSession(candidate.id, this.buildOptions());
      this.session = session;
      this.sessionPromise = null;
      this.deps.logger.info('会话已恢复', {
        sessionId: session.id,
        status: session.currentStatus,
      });
      return true;
    } catch (err) {
      this.recordRecoveryFailure(candidate.id, err);
      this.deps.logger.warn('会话恢复失败，回退为新会话', {
        sessionId: candidate.id,
        error: errorMessage(err),
      });
      return false;
    }
  }

  private recordRecoveryFailure(sessionId: SessionId | null, err: unknown): void {
    this.recoveryFailure = { sessionId, message: errorMessage(err) };
  }

  /**
   * 组装内核选项
   *
   * 创建时 scope 来自当前配置与工作区；恢复时 `Session.load` 以持久化 meta 的 scope 为准，
   * 这里传入的 scope 不生效，config 仍取当前配置（凭据不落盘）。
   */
  private buildOptions(): SessionCreateOptions {
    const appConfig = this.deps.config.getCached();
    const config: AgentConfig = {
      apiKey: appConfig.api.apiKey,
      baseUrl: appConfig.api.baseUrl,
      model: appConfig.api.model,
      temperature: appConfig.api.temperature,
      maxTokens: appConfig.api.maxTokens,
    };
    const workspace = this.deps.project.projectPath ?? process.cwd();
    // 快照只记录非敏感字段：apiKey 绝不进入持久化作用域
    const scope: SessionScope = {
      workspace,
      configSnapshot: {
        model: config.model,
        baseUrl: config.baseUrl,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
      },
    };
    const ports: SessionPorts = {
      store: this.store,
      confirm: (request) => this.awaitConfirm(request),
      logger: this.deps.logger,
      clock: systemClock,
      ids: defaultIdFactory,
      // 未绑定回答通道时保持缺省：内核按「不支持用户交互」降级
      ...(this.askUserHandler ? { askUser: this.askUserHandler } : {}),
    };
    return { config, scope, ports };
  }

  private async createFromSnapshot(): Promise<SessionLike> {
    const options = this.buildOptions();
    const session = await this.createSession(options);
    this.deps.logger.info('会话就绪', {
      sessionId: session.id,
      workspace: options.scope.workspace,
      model: options.config.model,
    });
    return session;
  }

  /** 内核确认端口：登记待决项并挂起，等待 UI 决议或取消收口 */
  private awaitConfirm(request: ToolConfirmRequest): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const key = confirmKey(request);
      const existing = this.pendingConfirms.get(key);
      if (existing) {
        this.deps.logger.warn('确认请求重复，覆盖旧等待', { key });
        this.pendingConfirms.delete(key);
        existing.resolve(false);
      }
      this.pendingConfirms.set(key, { request, resolve });
      this.deps.logger.info('等待工具确认', {
        key,
        tool: request.toolCall.name,
      });
    });
  }

  /** 对待决确认统一收口（取消 / 异常 / 正常终局） */
  private settleConfirms(ok: boolean): void {
    if (this.pendingConfirms.size === 0) return;
    const pending = [...this.pendingConfirms.values()];
    this.pendingConfirms.clear();
    this.deps.logger.warn('未决议确认自动收口', { count: pending.length, ok });
    for (const entry of pending) entry.resolve(ok);
  }

  private requireSession(): SessionLike {
    if (!this.session) throw new Error('会话尚未初始化');
    return this.session;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
