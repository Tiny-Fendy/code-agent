/**
 * 会话内核
 *
 * Session 是一段上下文连续、scope 固定、可持久化恢复的对话单元；
 * 它 1:1 持有一个 Agent，负责状态机、Run 编排、事件盖戳与流水记账。
 *
 * 边界约定：
 * - Agent 不感知会话，只通过三个观察钩子供 Session 记账；
 * - 内核零 IO，全部外部能力（存储、确认、时钟、ID）从端口注入；
 * - 每条对外事件在出口处附加 sessionId + runId，不改 AgentEvent 结构。
 *
 * 概念定义见 openspec/systems/session.md，设计决策见
 * openspec/changes/011-session-kernel/design.md。
 */

import type {
  AgentConfig,
  AgentEvent,
  ChatMessage,
  SessionEvent,
  SessionId,
  SessionInfo,
  SessionStatus,
  ToolCall,
  ToolResult,
  RunId,
  VerificationRecord,
  RunEvidence,
} from '../types.js';
import { Agent } from '../agent/Agent.js';
import { ContextManager } from '../context/ContextManager.js';
import { DEFAULT_AGENT_MODE, type AgentMode } from '../tools/toolProfiles.js';
import { parseTodoItems, type TodoItem } from '../tools/todo/types.js';
import { withProjectMemory } from './projectMemory.js';
import {
  SessionBusyError,
  SessionClosedError,
  SessionNotFoundError,
  SessionNotInitializedError,
} from './errors.js';
import type { SessionPorts, ToolConfirmRequest } from './ports.js';
import { TraceProjector } from './trace.js';
import type { TraceEntry } from './trace.js';
import type {
  LoadedSession,
  SessionMeta,
  SessionScope,
  SummaryRecord,
  RunHeader,
  RunRecord,
  RunResult,
  ChangeSetRecord,
} from './types.js';

/** 合法状态转移表（closed 为终态） */
const TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
  idle: ['running', 'closed'],
  running: ['awaiting_confirm', 'aborting', 'idle', 'closed'],
  awaiting_confirm: ['running', 'aborting', 'idle', 'closed'],
  aborting: ['idle', 'closed'],
  closed: [],
};

/** 唯一可能产生验证证据的工具 */
const RUN_COMMAND_TOOL = 'run_command';

/** 维护会话任务清单的工具（清单状态由 Session 派生） */
const TODO_TOOL_NAME = 'todo_write';

/** 会改动工作区文件的工具（成功执行才计为文件改动） */
const MUTATING_TOOLS = new Set(['write_file', 'edit_file']);

/** 验证记录保留的输出尾部（字符） */
const VERIFICATION_OUTPUT_CHARS = 2_000;

/** run_command 结果末行的退出码约定（与工具输出格式一致） */
const EXIT_CODE_PATTERN = /退出码:\s*(-?\d+)/;

/** 命令规范化：折叠空白后比较，避免缩进 / 多空格造成漏判 */
function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/**
 * 由工具结果构建验证记录
 *
 * 退出码是唯一判定依据；解析不到（超时 / 被信号终止）记 `failed` + `exitCode: null`，
 * 中断按 `not_executed` 收口。验证失败只写记录，不改 Run 终局。
 */
function buildVerificationRecord(
  command: string,
  result: ToolResult,
  verifiedAt: number,
): VerificationRecord {
  const matched = EXIT_CODE_PATTERN.exec(result.content);
  const exitCode = matched ? Number(matched[1]) : null;
  const status: VerificationRecord['status'] = result.interrupted
    ? 'not_executed'
    : exitCode === 0
      ? 'passed'
      : 'failed';
  const output = result.content.slice(-VERIFICATION_OUTPUT_CHARS);
  return {
    status,
    command,
    exitCode,
    verifiedAt,
    ...(output ? { output } : {}),
  };
}

/** 当前进行中的轮次上下文（确认包装、摘要落盘与终局补全需要） */
interface ActiveRun {
  runId: RunId;
  index: number;
  input: string;
  startedAt: number;
}

export interface SessionOptions {
  /** Agent 的模型/接口配置（含凭据，不进入 scope 快照） */
  config: AgentConfig;
  /** 会话作用域，创建时固定 */
  scope: SessionScope;
  /** 初始模式；缺省 build。恢复时以落盘 meta 为准，这里不生效 */
  mode?: AgentMode;
  ports: SessionPorts;
}

/** 宿主可见的会话能力（测试替身只需实现这些方法） */
export interface SessionLike {
  readonly id: SessionId;
  readonly currentStatus: SessionStatus;
  getSessionInfo(): SessionInfo;
  /** 切换模式（仅 idle 可用），返回切换后的会话信息 */
  setMode(mode: AgentMode): Promise<SessionInfo>;
  startRun(input: string): AsyncGenerator<SessionEvent, RunResult>;
  abort(): void;
  close(): Promise<void>;
}

export class Session implements SessionLike {
  private readonly ports: SessionPorts;
  private readonly agent: Agent;
  private readonly meta: SessionMeta;

  /** 当前状态（与 meta.status 同步） */
  private status: SessionStatus;
  private activeRun: ActiveRun | null = null;
  /** 是否处于轮次记账窗口（构造期注入历史时不记账） */
  private recording = false;
  private recorded: ChatMessage[] = [];
  /** 会话级任务清单（由 todo_write 成功执行派生，随会话落盘） */
  private todos: TodoItem[] = [];

  private constructor(
    options: SessionOptions,
    meta: SessionMeta,
    history: ChatMessage[],
    todos: TodoItem[] = [],
  ) {
    this.ports = options.ports;
    this.meta = meta;
    this.status = meta.status;
    this.todos = todos;
    // 项目记忆来自 scope（创建时读入、恢复时从 meta 带回），内核不重读文件
    this.agent = new Agent(
      withProjectMemory(options.config, meta.scope.projectMemory),
      meta.scope.workspace,
      {
        onConfirm: (toolCall) => this.handleConfirm(toolCall),
        onAskUser: options.ports.askUser,
        logger: options.ports.logger,
        initialMessages: history,
        onMessage: (message) => this.handleMessage(message),
        onSummary: (summary) => this.handleSummary(summary),
        ...(options.ports.toolPolicy ? { toolPolicy: options.ports.toolPolicy } : {}),
        mode: meta.mode ?? DEFAULT_AGENT_MODE,
      },
    );
  }

  /** 创建并持久化一个新会话 */
  static async create(options: SessionOptions): Promise<Session> {
    const { store, clock, ids } = options.ports;
    const now = clock.now();
    const meta: SessionMeta = {
      id: ids.nextSessionId(),
      scope: options.scope,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      runCount: 0,
      mode: options.mode ?? DEFAULT_AGENT_MODE,
    };
    await store.create(meta);
    return new Session(options, meta, []);
  }

  /** 从存储恢复会话：system → 最后一条摘要 → 其后各 Run 的消息 */
  static async load(sessionId: SessionId, options: SessionOptions): Promise<Session> {
    const loaded = await options.ports.store.load(sessionId);
    const history = buildReplayMessages(loaded);
    const status: SessionStatus = loaded.meta.status === 'closed' ? 'closed' : 'idle';
    const meta: SessionMeta = { ...loaded.meta, status };
    return new Session(options, meta, history, loaded.todos ?? []);
  }

  get id(): SessionId {
    return this.meta.id;
  }

  get scope(): SessionScope {
    return this.meta.scope;
  }

  get currentStatus(): SessionStatus {
    return this.status;
  }

  get runCount(): number {
    return this.meta.runCount;
  }

  /** 对外会话摘要（RPC `chat.getSession` 使用） */
  getSessionInfo(): SessionInfo {
    return {
      sessionId: this.meta.id,
      status: this.status,
      scope: this.meta.scope,
      mode: this.meta.mode ?? DEFAULT_AGENT_MODE,
      todos: this.todos.map((todo) => ({ ...todo })),
    };
  }

  /**
   * 切换会话模式（plan / build）
   *
   * 只在 idle 时允许：running / awaiting_confirm 中途抽换工具集，会让同一轮的
   * 工具表、提示词与已发出的工具调用互相矛盾。closed 为终态，也不允许切。
   *
   * 顺序是先改内存与 Agent、再落盘：落盘失败只告警——模式在本次运行内已生效，
   * 报错反而会让用户误以为切换失败。重启后以落盘值为准。
   */
  async setMode(mode: AgentMode): Promise<SessionInfo> {
    if (this.status === 'closed') throw new SessionClosedError(this.meta.id);
    if (this.status !== 'idle') throw new SessionBusyError(this.meta.id, this.status);
    if ((this.meta.mode ?? DEFAULT_AGENT_MODE) === mode) return this.getSessionInfo();

    const at = this.ports.clock.now();
    this.meta.mode = mode;
    this.meta.updatedAt = Math.max(this.meta.updatedAt, at);
    this.agent.setMode(mode);

    try {
      await this.ports.store.updateMode(this.meta.id, mode, at);
    } catch (err) {
      this.ports.logger.warn('会话模式落盘失败', {
        sessionId: this.meta.id,
        mode,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.ports.logger.info('会话模式切换', { sessionId: this.meta.id, mode });
    return this.getSessionInfo();
  }

  /** 历史快照（只读展示/诊断用） */
  getHistory(): ChatMessage[] {
    return this.agent.getHistory();
  }

  /**
   * 开始一轮完整往返
   *
   * 同步校验状态并占锁，返回事件流；终局为 RunResult。
   * 忙锁在内核：非 idle 抛 SessionBusyError，closed 抛 SessionClosedError。
   */
  startRun(input: string): AsyncGenerator<SessionEvent, RunResult> {
    if (this.status === 'closed') throw new SessionClosedError(this.meta.id);
    if (this.status !== 'idle') throw new SessionBusyError(this.meta.id, this.status);

    const runId = this.ports.ids.nextRunId();
    const index = this.meta.runCount + 1;
    const startedAt = this.ports.clock.now();

    this.activeRun = { runId, index, input, startedAt };
    this.transition('running');

    return this.runTurn(this.activeRun);
  }

  /** 中止当前 Run；只终止该轮，结束回到 idle */
  abort(): void {
    if (this.status !== 'running' && this.status !== 'awaiting_confirm') return;
    this.ports.logger.info('会话中断', { sessionId: this.meta.id, runId: this.activeRun?.runId });
    this.transition('aborting');
    this.agent.abort();
  }

  /** 关闭会话（幂等，终态只读） */
  async close(): Promise<void> {
    if (this.status === 'closed') return;
    this.transition('closed');
    this.agent.abort();
    try {
      await this.ports.store.updateStatus(this.meta.id, 'closed', this.ports.clock.now());
    } catch (err) {
      this.ports.logger.warn('关闭会话状态落盘失败', {
        sessionId: this.meta.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Run 执行体：header 写前 → 事件盖戳 → 终局补全 */
  private async *runTurn(
    run: ActiveRun,
  ): AsyncGenerator<SessionEvent, RunResult> {
    const header: RunHeader = {
      runId: run.runId,
      index: run.index,
      input: run.input,
      startedAt: run.startedAt,
    };

    // 轨迹与轮次同生命周期：每个 Run 独立投影，工具耗时只在轮内匹配
    const trace = new TraceProjector();

    this.recorded = [];
    this.recording = false;

    await this.emitTrace(run, trace.start(run.index, run.startedAt));

    // write-ahead：先落 header，进程崩溃也能发现"已开始未终局"
    try {
      await this.ports.store.appendRunHeader(this.meta.id, header);
      await this.persistStatus('running', run.startedAt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.ports.logger.error('Run header 落盘失败', { sessionId: this.meta.id, runId: run.runId, error: message });
      return this.finishRun(run, { status: 'failed', message }, false, undefined, trace);
    }

    this.recording = true;

    // 快照只在写工具执行前采集；端口缺失或失败都不阻断本轮
    const snapshotId = await this.beginSnapshot(run);
    // 终局证据只在本轮采集：验证命令命中 scope 才算数，文件改动按 mutating 工具成功判定
    const evidence = this.createRunEvidenceTracker(snapshotId);
    let finalized = false;
    try {
      // 中断发生在生成器开始迭代之前：直接以 aborted 收口，不启动 Agent
      if (this.status === 'aborting') {
        finalized = true;
        return await this.finishRun(run, { status: 'aborted' }, true, evidence.snapshot(), trace);
      }

      let outcome: RunRecord['outcome'];
      try {
        const gen = this.agent.run(run.input);
        // 任务清单派生：start 记下参数，result 成功后提交（避免校验失败的清单被落盘）
        let pendingTodos: { toolCallId: string; items: TodoItem[] } | null = null;
        let step = await gen.next();
        while (!step.done) {
          // await 保证写前快照在工具真正执行（下一次 gen.next）之前完成
          await evidence.observe(step.value);
          const entry = trace.project(step.value, this.ports.clock.now());
          if (entry) await this.emitTrace(run, entry);
          yield { ...step.value, sessionId: this.meta.id, runId: run.runId };

          const todoEvent = await this.handleTodoEvent(run, step.value, pendingTodos);
          if (todoEvent.event) {
            pendingTodos = todoEvent.pending;
            yield todoEvent.event;
          } else {
            pendingTodos = todoEvent.pending;
          }
          step = await gen.next();
        }
        outcome = step.value;
      } catch (err) {
        outcome = { status: 'failed', message: err instanceof Error ? err.message : String(err) };
      }

      finalized = true;
      return await this.finishRun(run, outcome, true, evidence.snapshot(), trace);
    } finally {
      // 消费方强制 return（RPC 取消）：生成器不再推进，由这里兜底收口
      if (!finalized) {
        this.ports.logger.warn('Run 被外部终止，按中断收口', {
          sessionId: this.meta.id,
          runId: run.runId,
        });
        this.agent.abort();
        await this.finishRun(run, { status: 'aborted' }, true, evidence.snapshot(), trace);
      }
    }
  }

  /** 终局收口：补全记录、回 idle（closed 保持终态） */
  private async finishRun(
    run: ActiveRun,
    outcome: RunRecord['outcome'],
    persist: boolean,
    evidence?: RunEvidence,
    trace?: TraceProjector,
  ): Promise<RunResult> {
    this.recording = false;
    const messages = this.recorded;
    this.recorded = [];
    this.activeRun = null;

    const endedAt = this.ports.clock.now();
    this.meta.runCount = Math.max(this.meta.runCount, run.index);
    this.meta.updatedAt = Math.max(this.meta.updatedAt, endedAt);

    if (persist) {
      const record: RunRecord = {
        runId: run.runId,
        index: run.index,
        input: run.input,
        startedAt: run.startedAt,
        endedAt,
        outcome,
        messages,
        ...(evidence?.verification ? { verification: evidence.verification } : {}),
        ...(evidence?.changeSet ? { changeSet: evidence.changeSet } : {}),
      };
      try {
        await this.ports.store.finalizeRun(this.meta.id, record);
      } catch (err) {
        this.ports.logger.warn('Run 终局落盘失败', {
          sessionId: this.meta.id,
          runId: run.runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.status !== 'closed') {
      this.transition('idle');
      await this.persistStatus('idle', endedAt);
    }

    // 终局标记：正常 / 中断都写；宿主据此与「无 end」区分崩溃现场
    if (trace) await this.emitTrace(run, trace.end(outcome, endedAt, run.startedAt));

    return { runId: run.runId, outcome, ...(evidence ?? {}) };
  }

  /** 轨迹写入：失败只记 warn，绝不影响本轮执行 */
  private async emitTrace(run: ActiveRun, entry: TraceEntry): Promise<void> {
    const sink = this.ports.trace;
    if (!sink) return;
    try {
      await sink.record(this.meta.id, run.runId, entry);
    } catch (err) {
      this.ports.logger.warn('运行轨迹写入失败，已跳过', {
        sessionId: this.meta.id,
        runId: run.runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 终局证据采集器
   *
   * 验证判定（6.4 spec）：只有「`run_command` 的实参命令规范化后与
   * `scope.verificationCommand` 完全相等」的执行才算验证，命中多次时取最后一次。
   * 退出码从工具结果文本的 `退出码: N` 行读取；解析不到（超时 / 信号 / 中断）
   * 记为 `failed` 且 `exitCode: null`，中断按 `not_executed` 收口。
   * 文件改动：`write_file` / `edit_file` 成功执行即视为改动了工作区。
   */
  /**
   * 终局证据采集器
   *
   * 验证判定（6.4 spec）：只有「`run_command` 的实参命令规范化后与
   * `scope.verificationCommand` 完全相等」的执行才算验证，命中多次时取最后一次。
   * 退出码从工具结果文本的 `退出码: N` 行读取；解析不到（超时 / 信号 / 中断）
   * 记为 `failed` 且 `exitCode: null`，中断按 `not_executed` 收口。
   * 变更集（第七期）：写工具开始时先经 `SnapshotPort` 备份，成功写入后计入
   * `changeSet.files`；`observe` 为异步，保证备份发生在工具真正执行之前。
   */
  private createRunEvidenceTracker(snapshotId?: string): {
    observe(event: AgentEvent): Promise<void>;
    snapshot(): RunEvidence;
  } {
    const expected = normalizeCommand(this.meta.scope.verificationCommand ?? '');
    const commands = new Map<string, string>();
    /** 写工具目标文件：toolCallId → 相对路径（结果成功才计入变更集） */
    const pendingWrites = new Map<string, string>();
    /** 备份失败的工具调用：文件仍可写，但不计入变更集（否则回滚会误删） */
    const uncaptured = new Set<string>();
    const changedFiles: string[] = [];
    const seenFiles = new Set<string>();
    let verification: VerificationRecord | undefined;
    let filesChanged = false;

    return {
      observe: async (event) => {
        if (event.type === 'tool_call_start' && MUTATING_TOOLS.has(event.data.toolName)) {
          const filePath = event.data.arguments?.file_path;
          if (typeof filePath !== 'string' || !filePath) return;
          pendingWrites.set(event.data.toolCallId, filePath);
          if (!snapshotId || !this.ports.snapshot) return;
          try {
            await this.ports.snapshot.capture(this.meta.id, snapshotId, filePath);
          } catch (err) {
            uncaptured.add(event.data.toolCallId);
            this.ports.logger.warn('写前快照失败，回滚可能缺失该文件', {
              sessionId: this.meta.id,
              path: filePath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }

        if (event.type === 'tool_call_start' && event.data.toolName === RUN_COMMAND_TOOL) {
          if (expected) commands.set(event.data.toolCallId, String(event.data.arguments.command ?? ''));
          return;
        }

        if (event.type === 'tool_call_result' && MUTATING_TOOLS.has(event.data.toolName)) {
          if (!event.data.result.success) return;
          filesChanged = true;
          const filePath = pendingWrites.get(event.data.toolCallId);
          if (
            filePath &&
            !uncaptured.has(event.data.toolCallId) &&
            !seenFiles.has(filePath)
          ) {
            seenFiles.add(filePath);
            changedFiles.push(filePath);
          }
          return;
        }

        if (event.type !== 'tool_call_result' || event.data.toolName !== RUN_COMMAND_TOOL) return;

        const command = commands.get(event.data.toolCallId);
        if (!command || normalizeCommand(command) !== expected) return;
        verification = buildVerificationRecord(command, event.data.result, this.ports.clock.now());
      },
      snapshot: () => ({
        ...(verification ? { verification } : {}),
        ...(filesChanged ? { filesChanged: true } : {}),
        ...(snapshotId && changedFiles.length
          ? { changeSet: { snapshotId, files: [...changedFiles] } }
          : {}),
      }),
    };
  }

  /**
   * 从事件流派生任务清单（todo_write）
   *
   * 为什么放在 Session 而不是 Agent：清单是**会话资产**（跨 Run、可恢复、要落盘），
   * Agent 层不应知道"哪个工具会改会话状态"。这与「run_command 结果匹配验证命令」
   * 同构——内核按工具语义解释事件，而不是给 Agent 加业务分支。
   *
   * 两段式：`tool_call_start` 记下参数，`tool_call_result` 成功后才提交。
   * 只有 start 就提交的话，参数校验失败（例如两条 in_progress）也会把脏清单落盘。
   */
  private async handleTodoEvent(
    run: ActiveRun,
    event: AgentEvent,
    pending: { toolCallId: string; items: TodoItem[] } | null,
  ): Promise<{
    event: SessionEvent | null;
    pending: { toolCallId: string; items: TodoItem[] } | null;
  }> {
    if (event.type === 'tool_call_start' && event.data.toolName === TODO_TOOL_NAME) {
      const items = parseTodoItems(event.data.arguments?.todos);
      // 参数形状不合法时不进入待提交状态（工具本身也会以失败结果收口）
      return { event: null, pending: items ? { toolCallId: event.data.toolCallId, items } : null };
    }

    if (event.type === 'tool_call_result' && pending?.toolCallId === event.data.toolCallId) {
      if (!event.data.result.success) return { event: null, pending: null };

      this.todos = pending.items;
      try {
        await this.ports.store.saveTodos(this.meta.id, pending.items);
      } catch (err) {
        // 落盘失败不阻断本轮：清单在内存里已经生效，UI 仍能看到最新状态
        this.ports.logger.warn('任务清单落盘失败', {
          sessionId: this.meta.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return {
        event: {
          type: 'todo_updated',
          data: { todos: pending.items.map((todo) => ({ ...todo })) },
          sessionId: this.meta.id,
          runId: run.runId,
        },
        pending: null,
      };
    }

    return { event: null, pending };
  }

  /** 为本轮初始化快照容器；端口缺失或失败返回 undefined，不阻断本轮 */
  private async beginSnapshot(run: ActiveRun): Promise<string | undefined> {
    const snapshot = this.ports.snapshot;
    if (!snapshot) return undefined;
    try {
      return await snapshot.begin(this.meta.id, run.runId);
    } catch (err) {
      this.ports.logger.warn('快照初始化失败，本轮不记录变更集', {
        sessionId: this.meta.id,
        runId: run.runId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** 高危工具确认：进入 awaiting_confirm，缺失或异常一律拒绝（fail closed） */
  private async handleConfirm(toolCall: ToolCall): Promise<boolean> {
    const run = this.activeRun;
    if (!run || this.status === 'closed' || this.status === 'aborting') {
      this.ports.logger.warn('确认请求缺少活动轮次，按拒绝处理', { sessionId: this.meta.id, tool: toolCall.name });
      return false;
    }

    const request: ToolConfirmRequest = {
      sessionId: this.meta.id,
      runId: run.runId,
      toolCall,
    };

    const confirm = this.ports.confirm;
    if (typeof confirm !== 'function') {
      this.ports.logger.warn('确认端口缺失，按拒绝处理', { sessionId: this.meta.id, tool: toolCall.name });
      return false;
    }

    this.transition('awaiting_confirm');
    try {
      return await confirm(request);
    } catch (err) {
      this.ports.logger.warn('确认端口异常，按拒绝处理', {
        sessionId: this.meta.id,
        tool: toolCall.name,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      // abort 期间状态已是 aborting，不得误改回 running
      if (this.status === 'awaiting_confirm') this.transition('running');
    }
  }

  /**
   * 消息观察者：仅记账窗口内的消息
   *
   * 构造期注入的历史与压缩替换都不计入当前轮。
   */
  private handleMessage(message: ChatMessage): void {
    if (this.recording) this.recorded.push(message);
  }

  /** 摘要观察者：落盘摘要记录（覆盖边界为当前进行中的 Run index） */
  private handleSummary(text: string): void {
    const run = this.activeRun;
    if (!run) {
      this.ports.logger.warn('摘要发生在轮次之外，忽略', { sessionId: this.meta.id });
      return;
    }
    const summary: SummaryRecord = {
      coveredBeforeTurnIndex: run.index,
      text,
      createdAt: this.ports.clock.now(),
    };
    void this.ports.store.appendSummary(this.meta.id, summary).catch((err: unknown) => {
      this.ports.logger.warn('摘要落盘失败', {
        sessionId: this.meta.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** 状态转移（非法转移抛错，调用方应在入场处保证前置条件） */
  private transition(next: SessionStatus): void {
    const allowed = TRANSITIONS[this.status];
    if (!allowed.includes(next)) {
      throw new Error(`非法会话状态转移：${this.status} → ${next}`);
    }
    this.status = next;
    this.meta.status = next;
  }

  /** 状态落盘（失败只记日志，不改变内存状态机） */
  private async persistStatus(status: SessionStatus, at: number): Promise<void> {
    try {
      await this.ports.store.updateStatus(this.meta.id, status, at);
    } catch (err) {
      this.ports.logger.warn('会话状态落盘失败', {
        sessionId: this.meta.id,
        status,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * 重放恢复：system 由 Agent 重新生成，这里只产出摘要与后续 Run 的消息
 *
 * 只取最后一条摘要（后续压缩天然覆盖先前摘要），从覆盖边界对应轮次开始重放；
 * 未终局（interrupted）的轮次不进入上下文。
 */
function buildReplayMessages(loaded: LoadedSession): ChatMessage[] {
  const lastSummary = loaded.summaries[loaded.summaries.length - 1];
  const history: ChatMessage[] = [];
  if (lastSummary) {
    history.push(ContextManager.createSummaryMessage(lastSummary.text));
  }
  const coveredBefore = lastSummary?.coveredBeforeTurnIndex;
  for (const run of loaded.runs) {
    if (run.outcome.status === 'interrupted') continue;
    if (coveredBefore !== undefined && run.index < coveredBefore) continue;
    history.push(...run.messages);
  }
  return history;
}

// 重新导出错误类型，便于宿主从同一入口捕获
export {
  SessionBusyError,
  SessionClosedError,
  SessionNotFoundError,
  SessionNotInitializedError,
};
