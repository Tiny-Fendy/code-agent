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
  RollbackResult,
  RunDiff,
  RunId,
  RunTrace,
  SessionEvent,
  SessionInfo,
  SessionId,
  SessionListResult,
  SessionStatus,
  SessionSummary,
  SessionTranscript,
  TranscriptMessage,
  UserInputCallback,
  VerificationConfig,
  VerificationSetup,
  VerificationSource,
} from '@code-agent/contracts';
import {
  InMemorySessionStore,
  Session,
  SessionNotInitializedError,
  defaultIdFactory,
  systemClock,
  type ToolPolicy,
} from '@code-agent/agent-core';
import {
  readProjectMemory as defaultReadProjectMemory,
  type ProjectMemoryReader,
} from '../../project/projectMemory';
import {
  verificationPort as defaultVerificationPort,
  type VerificationPort,
} from '../../project/verification';
import type { RunDiffReader } from '../../store/runDiff';
import type { RunRollbackReader } from '../../store/rollback';
import type { RunTraceReader } from '../../store/trace';
import type {
  AgentMode,
  SessionLike,
  SessionMeta,
  SessionPorts,
  ProjectMemory,
  SessionScope,
  SessionStore,
  SnapshotPort,
  ToolConfirmRequest,
  RunResult,
  RunTraceSink,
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
  /** 新会话初始模式；缺省由内核按 build 处理（偏好层注入） */
  mode?: AgentMode;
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
  /** 项目记忆读取：缺省读取工作区 `AGENTS.md`，测试可注入替身 */
  readProjectMemory?: ProjectMemoryReader;
  /** 验证路径探测与 `.agent/` 写入：缺省使用真实工作区，测试可注入替身 */
  verification?: VerificationPort;
  /** 写前快照：按工作区构造（组合根注入磁盘实现），缺省不做快照 */
  snapshot?: (workspace: string) => SnapshotPort;
  /** 变更差异读取：按工作区构造；缺省返回空差异 */
  runDiff?: (workspace: string) => RunDiffReader;
  /** 变更回滚：按工作区构造；缺省不支持回滚（返回空结果） */
  rollback?: (workspace: string) => RunRollbackReader;
  /** 运行轨迹写入：缺省不记录轨迹 */
  traceSink?: RunTraceSink;
  /** 运行轨迹读取：缺省返回 `missing` */
  runTrace?: RunTraceReader;
  /** 工具权限策略：缺省不启用（全部按工具元数据走确认） */
  toolPolicy?: ToolPolicy;
  /**
   * 新建会话的初始模式：缺省 `build`
   *
   * 模式本身是会话状态（`meta.json`）；这里读的是应用偏好「上次用的模式」，
   * 只决定新会话从哪里开始，不影响已存在的会话。
   */
  defaultMode?: () => AgentMode;
  /** 会话模式切换成功后的通知（宿主据此更新偏好，不参与会话状态） */
  onModeChanged?: (mode: AgentMode) => void;
}

/** 待决确认：完整键与决议函数 */
interface PendingConfirm {
  request: ToolConfirmRequest;
  resolve: (ok: boolean) => void;
}

/**
 * 早到决议：UI 在宿主登记待决表之前送达的确认结果
 *
 * 事件帧与 RPC 决议是两条独立通道，UI 可能在 `awaitConfirm` 注册前就回包；
 * 暂存后由登记方消费，避免「先到的决议被当成未知 id 丢弃」。
 * 键包含 sessionId/runId，跨轮次互不命中；Run 结束或中断时清理。
 */
interface EarlyDecision {
  ok: boolean;
  sessionId: SessionId;
  runId: RunId;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/** 确认归属：由宿主转发 confirm 事件时登记，供 RPC 决议反查 scope */
interface ConfirmTarget {
  sessionId: SessionId;
  runId: RunId;
}

/** 早到决议的存活时间：超过仍无对应确认请求则视为无主条目丢弃 */
const CONFIRM_DECISION_TTL_MS = 30_000;

/** 重连恢复的等待上限：abort 后内核需要排空生成器，通常毫秒级 */
const RECOVER_WAIT_TIMEOUT_MS = 2_000;
const RECOVER_WAIT_INTERVAL_MS = 20;

/** 确认决议键：sessionId:runId:toolCallId */
function confirmKey(request: ToolConfirmRequest): string {
  return `${request.sessionId}:${request.runId}:${request.toolCall.id}`;
}

/** 由归属与 toolCallId 拼装决议键 */
function targetKey(target: ConfirmTarget, toolCallId: string): string {
  return `${target.sessionId}:${target.runId}:${toolCallId}`;
}

export class SessionHost {
  private session: SessionLike | null = null;
  private sessionPromise: Promise<SessionLike> | null = null;
  private readonly store: SessionStore;
  private readonly createSession: SessionFactory;
  private readonly loadSession: SessionLoader;
  private readonly readProjectMemory: ProjectMemoryReader;
  private readonly verification: VerificationPort;
  private readonly pendingConfirms = new Map<string, PendingConfirm>();
  /** 确认归属：转发 confirm 事件时登记 toolCallId → session/run */
  private readonly confirmTargets = new Map<string, ConfirmTarget>();
  /** 早到决议：按 sessionId:runId:toolCallId 暂存，待内核登记待决表时消费 */
  private readonly earlyDecisions = new Map<string, EarlyDecision>();
  /** 最近一次启动恢复失败；成功恢复或新建后保持上次失败记录供 UI 查询 */
  private recoveryFailure: RecoveryFailure | null = null;
  /** ask_user 端口；由 ChatServiceImpl 构造时绑定（问答待决表在服务层） */
  private askUserHandler: UserInputCallback | null = null;

  constructor(private readonly deps: SessionHostDeps) {
    this.store = deps.store ?? new InMemorySessionStore();
    this.createSession = deps.createSession ?? ((options) => Session.create(options));
    this.loadSession =
      deps.loadSession ?? ((sessionId, options) => Session.load(sessionId, options));
    this.readProjectMemory = deps.readProjectMemory ?? defaultReadProjectMemory;
    this.verification = deps.verification ?? defaultVerificationPort;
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
    return this.run(session, session.startRun(message));
  }

  /**
   * UI 决议：按 sessionId:runId:toolCallId 命中当前待决项，first-wins
   *
   * 归属在宿主转发 `tool_call_confirm` 时登记；未知 id（旧轮次 / 伪造）直接丢弃，
   * 绝不跨轮次暂存。决议先于内核登记到达时按完整键暂存，由 `awaitConfirm` 消费。
   */
  confirm(toolCallId: string, ok: boolean): void {
    const target = this.confirmTargets.get(toolCallId);
    if (!target) {
      this.deps.logger.warn('未知确认目标，已丢弃', { toolCallId, ok });
      return;
    }
    const key = targetKey(target, toolCallId);

    const pending = this.pendingConfirms.get(key);
    if (pending) {
      this.pendingConfirms.delete(key);
      this.deps.logger.info('确认决议', {
        key,
        tool: pending.request.toolCall.name,
        ok,
      });
      pending.resolve(ok);
      return;
    }

    if (this.earlyDecisions.has(key)) {
      this.deps.logger.warn('重复的早到确认决议，忽略', { key, toolCallId, ok });
      return;
    }

    const timer = setTimeout(() => {
      const entry = this.earlyDecisions.get(key);
      if (entry?.timer !== timer) return;
      this.earlyDecisions.delete(key);
      this.deps.logger.warn('早到确认决议过期，已丢弃', { key, toolCallId });
    }, CONFIRM_DECISION_TTL_MS);
    timer.unref?.();

    this.earlyDecisions.set(key, {
      ok,
      sessionId: target.sessionId,
      runId: target.runId,
      expiresAt: Date.now() + CONFIRM_DECISION_TTL_MS,
      timer,
    });
    this.deps.logger.info('确认决议早到，暂存等待登记', {
      key,
      toolCallId,
      ok,
      ttlMs: CONFIRM_DECISION_TTL_MS,
    });
  }

  /** 取消当前轮：先解除确认等待，再让内核在检查点停止 */
  abort(): void {
    this.session?.abort();
    this.settleConfirms(false);
    this.clearEarlyDecisions('中断');
  }

  /**
   * 重连恢复：收口渲染进程失联后遗留的轮次，等待会话回到 idle
   *
   * reload 后旧流句柄已消失，主进程的泵仍在消费生成器，会话会停在
   * running / awaiting_confirm，新的 send 永远命中 busy。孤儿轮次已无人可见，
   * 复用中断链路驱动内核自然终局；closed 是终态，无可恢复。
   */
  async recover(): Promise<void> {
    const session = this.session;
    if (!session) return;
    if (session.currentStatus === 'idle' || session.currentStatus === 'closed') return;
    this.abort();
    await this.waitUntilIdle(session);
  }

  /** 等待会话离开非 idle 状态；兜底超时避免恢复请求永久挂起 */
  private async waitUntilIdle(session: SessionLike): Promise<void> {
    const deadline = Date.now() + RECOVER_WAIT_TIMEOUT_MS;
    while (session.currentStatus !== 'idle' && session.currentStatus !== 'closed') {
      if (Date.now() >= deadline) {
        this.deps.logger.warn('会话恢复等待超时', {
          sessionId: session.id,
          status: session.currentStatus,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, RECOVER_WAIT_INTERVAL_MS));
    }
  }

  /** 关闭会话（终态只读）；幂等 */
  async close(): Promise<void> {
    this.settleConfirms(false);
    this.clearEarlyDecisions('关闭');
    this.confirmTargets.clear();
    await this.session?.close();
  }

  getSessionInfo(): SessionInfo {
    return this.requireSession().getSessionInfo();
  }

  /**
   * 切换当前会话模式（plan / build）
   *
   * 校验与落盘都在内核：忙 / 已关闭由 `Session.setMode` 抛错，
   * 宿主编排层只做转发，避免同一套状态规则在两层各写一遍。
   * 成功后再通知外部（宿主用它把模式记为「新建会话的默认值」）。
   */
  async setMode(mode: AgentMode): Promise<SessionInfo> {
    const info = await this.requireSession().setMode(mode);
    this.deps.onModeChanged?.(mode);
    return info;
  }

  /**
   * 验证路径探测：只读
   *
   * 已配置则返回 `.agent/verification.json` 的落盘内容，否则按
   * 「记忆 > CI 实测命令 > 标记文件」给出建议；不写文件、不执行命令。
   */
  async getVerificationSetup(): Promise<VerificationSetup> {
    return this.verification.getSetup(this.workspace());
  }

  /** 用户确认验证命令：由宿主写入工作区 `.agent/`（模型的写工具不允许） */
  async confirmVerification(
    command: string,
    source?: VerificationSource,
  ): Promise<VerificationConfig> {
    return this.verification.confirm(this.workspace(), command, source);
  }

  /**
   * 读取一轮变更差异（只读）
   *
   * 以落盘 `Run.changeSet` 为索引：无变更集或未装配差异读取器时返回空列表。
   */
  async getRunDiff(sessionId: SessionId, runId: string): Promise<RunDiff> {
    const loaded = await this.store.load(sessionId);
    const changeSet = loaded.runs.find((run) => run.runId === runId)?.changeSet;
    if (!changeSet) return { sessionId, runId, files: [] };
    const reader = this.deps.runDiff?.(this.workspace());
    if (!reader) return { sessionId, runId, files: [] };
    return reader.read({ sessionId, runId, changeSet });
  }

  /**
   * 回滚一轮的变更（写操作）
   *
   * 只处理 `Run.changeSet.files` 内的路径；`files` 缺省表示全部。
   * 无变更集或未装配回滚器时返回空结果（不视为错误）。
   */
  async rollbackRun(
    sessionId: SessionId,
    runId: string,
    files?: string[],
  ): Promise<RollbackResult> {
    const loaded = await this.store.load(sessionId);
    const changeSet = loaded.runs.find((run) => run.runId === runId)?.changeSet;
    if (!changeSet) return { sessionId, runId, files: [] };
    const reader = this.deps.rollback?.(this.workspace());
    if (!reader) return { sessionId, runId, files: [] };
    return reader.rollback({ sessionId, runId, changeSet, files });
  }

  /**
   * 读取一轮运行轨迹（只读）
   *
   * 轨迹文件缺失时返回 `missing`；未装配读取器时同样按缺失处理，
   * 不抛错，避免旧会话 / 未开轨迹的 Run 让 UI 报错。
   */
  async getRunTrace(sessionId: SessionId, runId: string): Promise<RunTrace> {
    if (!this.deps.runTrace) return { sessionId, runId, status: 'missing', entries: [] };
    return this.deps.runTrace.read({ sessionId, runId });
  }

  /** 当前工作区：与建会话时的快照规则一致 */
  private workspace(): string {
    return this.deps.project.projectPath ?? process.cwd();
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

  /**
   * 包装内核生成器：外部强制 return（RPC 取消）时驱动内核走中断收口
   *
   * 关键点：不能直接 return 内核生成器（那会跳过后半段收口，留下未配对 tool_call）。
   * 先置中断，再把内核排空到自然终局——过程事件因流已关闭而被丢弃，
   * 但固化后的 partial、补齐的 tool 结果会经 Session 记账落盘，会话也能回到 idle。
   */
  private async *run(
    session: SessionLike,
    inner: AsyncGenerator<SessionEvent, RunResult>,
  ): AsyncGenerator<SessionEvent, RunResult> {
    let completed = false;
    let scope: ConfirmTarget | null = null;
    try {
      while (true) {
        const next = await inner.next();
        if (next.done) {
          completed = true;
          return next.value;
        }
        const event = next.value;
        scope = { sessionId: event.sessionId, runId: event.runId };
        // 登记确认归属：UI 收到 confirm 事件后才能回包，据此按 session/run 精确命中
        if (event.type === 'tool_call_confirm') {
          this.confirmTargets.set(event.data.toolCallId, scope);
        }
        yield event;
      }
    } finally {
      // 只有本层被外部 return（或内层异常）才算中断；正常终局不做收口动作
      if (!completed) {
        // 先置中断再收口确认：保证挂起中的确认收到的是「中断」而不是「拒绝」
        session.abort();
        this.settleConfirms(false);
        try {
          for (;;) {
            const step = await inner.next();
            if (step.done) break;
          }
        } catch (err) {
          this.deps.logger.warn('中断收口时内核异常', {
            error: errorMessage(err),
          });
        }
      }
      // Run 结束（正常或中断）后清理本轮确认归属与早到决议，防止跨轮命中
      if (scope) {
        this.clearRunConfirmState(scope);
      }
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
   * 创建时 scope 来自当前配置、工作区、项目记忆与已确认的验证命令；恢复时
   * `Session.load` 以持久化 meta 的 scope 为准（含 `projectMemory` 与
   * `verificationCommand`），这里传入的 scope 不生效，config 仍取当前配置（凭据不落盘）。
   */
  private buildOptions(
    extra: { memory?: ProjectMemory; verificationCommand?: string } = {},
  ): SessionCreateOptions {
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
      ...(extra.memory ? { projectMemory: extra.memory } : {}),
      ...(extra.verificationCommand ? { verificationCommand: extra.verificationCommand } : {}),
    };
    const ports: SessionPorts = {
      store: this.store,
      confirm: (request) => this.awaitConfirm(request),
      logger: this.deps.logger,
      clock: systemClock,
      ids: defaultIdFactory,
      // 未绑定回答通道时保持缺省：内核按「不支持用户交互」降级
      ...(this.askUserHandler ? { askUser: this.askUserHandler } : {}),
      // 快照按工作区构造：端口缺失时内核跳过快照，主流程不受影响
      ...(this.deps.snapshot ? { snapshot: this.deps.snapshot(workspace) } : {}),
      // 轨迹端口缺失时内核不记录轨迹（观测线，不影响恢复）
      ...(this.deps.traceSink ? { trace: this.deps.traceSink } : {}),
      // 权限策略缺失时内核全部按工具元数据走确认
      ...(this.deps.toolPolicy ? { toolPolicy: this.deps.toolPolicy } : {}),
    };
    return { config, scope, ports };
  }

  private async createFromSnapshot(): Promise<SessionLike> {
    const memory = await this.loadProjectMemory();
    const verificationCommand = await this.loadVerificationCommand();
    const options = this.buildOptions({ memory, verificationCommand });
    const defaultMode = this.deps.defaultMode?.();
    const session = await this.createSession(
      defaultMode ? { ...options, mode: defaultMode } : options,
    );
    this.deps.logger.info('会话就绪', {
      sessionId: session.id,
      workspace: options.scope.workspace,
      model: options.config.model,
    });
    return session;
  }

  /** 读取项目记忆；失败只告警，不阻断建会话 */
  private async loadProjectMemory(): Promise<ProjectMemory | undefined> {
    const workspace = this.deps.project.projectPath ?? process.cwd();
    try {
      return await this.readProjectMemory(workspace);
    } catch (err) {
      this.deps.logger.warn('读取项目记忆失败，已跳过', {
        workspace,
        error: errorMessage(err),
      });
      return undefined;
    }
  }

  /** 读取已确认的验证命令；失败只告警，不阻断建会话 */
  private async loadVerificationCommand(): Promise<string | undefined> {
    const workspace = this.workspace();
    try {
      return await this.verification.readCommand(workspace);
    } catch (err) {
      this.deps.logger.warn('读取验证命令失败，已跳过', {
        workspace,
        error: errorMessage(err),
      });
      return undefined;
    }
  }

  /** 内核确认端口：优先消费早到决议，否则登记待决项并挂起 */
  private awaitConfirm(request: ToolConfirmRequest): Promise<boolean> {
    const toolCallId = request.toolCall.id;
    const target: ConfirmTarget = { sessionId: request.sessionId, runId: request.runId };
    // 内核登记即视为归属已确认（事件转发可能被直接消费方跳过）
    this.confirmTargets.set(toolCallId, target);

    const key = confirmKey(request);
    const early = this.earlyDecisions.get(key);
    if (early) {
      clearTimeout(early.timer);
      this.earlyDecisions.delete(key);
      if (early.expiresAt >= Date.now()) {
        this.deps.logger.info('消费早到确认决议', {
          key,
          toolCallId,
          tool: request.toolCall.name,
          ok: early.ok,
        });
        return Promise.resolve(early.ok);
      }
      // 已过期：按未知 id 处理，走正常登记流程
      this.deps.logger.warn('早到确认决议已过期，按未知处理', { key, toolCallId });
    }

    return new Promise<boolean>((resolve) => {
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

  /** 清理早到决议及其 TTL 定时器（关闭 / 中断） */
  private clearEarlyDecisions(reason: string): void {
    this.clearEarlyDecisionsWhere(() => true, reason);
  }

  /** 清理某一轮次的确认归属与早到决议（Run 正常结束或中断） */
  private clearRunConfirmState(scope: ConfirmTarget): void {
    this.clearEarlyDecisionsWhere(
      (entry) => entry.sessionId === scope.sessionId && entry.runId === scope.runId,
      'Run 结束',
    );
    for (const [toolCallId, target] of this.confirmTargets) {
      if (target.sessionId === scope.sessionId && target.runId === scope.runId) {
        this.confirmTargets.delete(toolCallId);
      }
    }
    // 兜底：不应残留的本轮待决项按拒绝收口（fail-closed）
    for (const [key, pending] of this.pendingConfirms) {
      const { sessionId, runId } = pending.request;
      if (sessionId === scope.sessionId && runId === scope.runId) {
        this.pendingConfirms.delete(key);
        pending.resolve(false);
      }
    }
  }

  /** 按条件清理早到决议，统一记 warn 便于排查跨轮泄漏 */
  private clearEarlyDecisionsWhere(
    predicate: (entry: EarlyDecision) => boolean,
    reason: string,
  ): void {
    let count = 0;
    for (const [key, entry] of this.earlyDecisions) {
      if (!predicate(entry)) continue;
      clearTimeout(entry.timer);
      this.earlyDecisions.delete(key);
      count++;
    }
    if (count > 0) {
      this.deps.logger.warn('清理早到确认决议', { reason, count });
    }
  }

  private requireSession(): SessionLike {
    if (!this.session) throw new SessionNotInitializedError();
    return this.session;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
