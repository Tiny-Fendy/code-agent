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
  SessionEvent,
  SessionInfo,
  SessionId,
  SessionStatus,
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

export interface SessionHostDeps {
  config: ConfigSource;
  project: ProjectSource;
  logger: Logger;
  /** 会话存储（过渡期为内存实现，磁盘实现属 A 任务） */
  store?: SessionStore;
  createSession?: SessionFactory;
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
  private readonly pendingConfirms = new Map<string, PendingConfirm>();
  /** ask_user 端口；由 ChatServiceImpl 构造时绑定（问答待决表在服务层） */
  private askUserHandler: UserInputCallback | null = null;

  constructor(private readonly deps: SessionHostDeps) {
    this.store = deps.store ?? new InMemorySessionStore();
    this.createSession = deps.createSession ?? ((options) => Session.create(options));
  }

  /** 绑定用户输入端口；必须在 init 前调用，端口在会话创建时固化 */
  setAskUserHandler(handler: UserInputCallback | null): void {
    this.askUserHandler = handler;
  }

  /** 预热会话（组合根启动时调用，保证 send / getSession 同步可用） */
  async init(): Promise<void> {
    await this.ensureSession();
  }

  /** 开始一轮；忙锁 / closed 由内核抛错，本层不吞 */
  send(message: string): AsyncGenerator<SessionEvent, RunResult> {
    // 同步取会话：未初始化 / 忙锁都在调用点立即抛错，便于 RPC 层映射业务码
    const session = this.requireSession();
    return this.run(session, message);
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

  get currentStatus(): SessionStatus | null {
    return this.session?.currentStatus ?? null;
  }

  get sessionId(): SessionId | null {
    return this.session?.id ?? null;
  }

  /** 包装内核生成器：外部强制 return（RPC 取消）时驱动内核走中断收口 */
  private async *run(
    session: SessionLike,
    message: string,
  ): AsyncGenerator<SessionEvent, RunResult> {
    const inner = session.startRun(message);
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

  private async createFromSnapshot(): Promise<SessionLike> {
    const appConfig = this.deps.config.getCached();
    const agentConfig: AgentConfig = {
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
        model: agentConfig.model,
        baseUrl: agentConfig.baseUrl,
        temperature: agentConfig.temperature,
        maxTokens: agentConfig.maxTokens,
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

    const session = await this.createSession({ config: agentConfig, scope, ports });
    this.deps.logger.info('会话就绪', {
      sessionId: session.id,
      workspace,
      model: agentConfig.model,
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
