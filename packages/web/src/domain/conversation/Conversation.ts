/**
 * 会话聚合根
 *
 * 职责：持有全部轮次、守住业务不变量、对外导出只读快照与订阅。
 * 约束：
 * - 所有方法同步返回，不含任何 I/O
 * - 依赖零外部包（不认识 AgentEvent / SendResult，翻译在 application/intake）
 * - 快照按消息级缓存：未变更的消息复用旧快照对象，配合 React.memo 做到只重渲变更消息
 */

import { Run } from './Run';
import { ToolCallPart } from './parts';
import type { Message } from './Message';
import type { AgentMode, ConversationSnapshot, MessageSnapshot, TodoSnapshot } from './snapshot';
import {
  toRunError,
  type ConversationStatus,
  type ToolOutcome,
  type RunOutcome,
} from './outcome';

export interface ConversationInit {
  id?: string;
  /** History 预留：从持久化轮次恢复（当前恒为空） */
  initialRuns?: Run[];
}

/** ask_user 工具名：提问随 tool_call_start.arguments 送达 */
const ASK_USER_TOOL = 'ask_user';

export class Conversation {
  private sessionId: string;

  /** 真实会话 id（主进程 Session 的 sessionId；未绑定时为占位值） */
  get id(): string {
    return this.sessionId;
  }

  private readonly runs: Run[] = [];
  private readonly listeners = new Set<() => void>();
  /** 消息级快照缓存：touch 后失效 */
  private readonly messageSnapshots = new Map<string, MessageSnapshot>();
  /** 项目记忆超长（宿主 getSession 返回 scope 后设置） */
  private projectMemoryOversized = false;
  /** 会话模式（宿主 getSession / setMode 同步；渲染侧只读展示） */
  private mode: AgentMode = 'build';
  /** 会话级任务清单（由 todo_updated 事件与 getSession 同步） */
  private todos: TodoSnapshot[] = [];

  constructor(init: ConversationInit = {}) {
    this.sessionId = init.id ?? 'default';
    if (init.initialRuns) this.runs.push(...init.initialRuns);
  }

  /**
   * 绑定主进程返回的真实 sessionId
   *
   * 只允许在首轮开始前绑定：轮次开始后 id 参与消息缓存键，变更会破坏快照一致性。
   */
  bindSessionId(sessionId: string): void {
    if (this.runs.length > 0 || this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.emit();
  }

  /**
   * 记录项目记忆是否超长
   *
   * 由宿主的会话 scope 派生（内核在超长时不注入、也不截断），
   * 渲染侧据此提示用户精简 `AGENTS.md` 后新建会话。
   */
  setProjectMemoryOversized(oversized: boolean): void {
    if (this.projectMemoryOversized === oversized) return;
    this.projectMemoryOversized = oversized;
    this.emit();
  }

  /** 同步会话模式（仅主进程确认后才更新，避免界面先于内核显示新模式） */
  setMode(mode: AgentMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.emit();
  }

  /** 整体替换任务清单（全量替换语义与内核一致） */
  setTodos(todos: TodoSnapshot[]): void {
    this.todos = todos.map((todo) => ({ ...todo }));
    this.emit();
  }

  // ---- 查询 ----

  /** 当前活动轮次（无终局的那一轮） */
  private get currentRun(): Run | null {
    const last = this.runs[this.runs.length - 1];
    return last && last.isActive ? last : null;
  }

  /** 是否有在途轮次 */
  get isStreaming(): boolean {
    return this.currentRun !== null;
  }

  /**
   * 会话阶段（派生而非存储：待决 id 一归零就回到 streaming）
   */
  get status(): ConversationStatus {
    if (!this.isStreaming) return 'idle';
    if (this.pendingConfirmId) return 'awaitingConfirm';
    if (this.pendingAskId) return 'awaitingInput';
    return 'streaming';
  }

  /**
   * 当前挂起的工具确认 id
   *
   * 从活动轮次的片段派生而非另存字段：避免状态冗余与不同步。
   * 轮次结束后自然归零（历史卡片残留 awaitingConfirm 态但不可决议）。
   */
  get pendingConfirmId(): string | null {
    const run = this.currentRun;
    if (!run) return null;
    for (const msg of run.assistants) {
      for (const part of msg.parts) {
        if (part instanceof ToolCallPart && part.isAwaitingConfirm) return part.id;
      }
    }
    return null;
  }

  /** 当前挂起的 ask_user 调用 id；与 pendingConfirmId 一样只在活动轮次内有效 */
  get pendingAskId(): string | null {
    const run = this.currentRun;
    if (!run) return null;
    for (const msg of run.assistants) {
      for (const part of msg.parts) {
        if (part instanceof ToolCallPart && part.isAwaitingInput) return part.id;
      }
    }
    return null;
  }

  /** 重试目标：最后一轮的用户输入（无则 null） */
  get retryTarget(): string | null {
    const last = this.runs[this.runs.length - 1];
    return last ? last.user.text : null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- 变更（同步 + 守不变量）----

  /**
   * 开启新一轮，返回本轮 runId
   *
   * 返回 runId 是事件路由的前提：上游 toolCallId 只在一轮内唯一
   * （mock 剧本会跨轮复用同一 id，真实模型也没有全局唯一承诺），
   * 因此后续每个事件都必须带上 runId 才能定位到正确的轮次。
   *
   * 不变量：同一时刻只允许一轮在途。
   */
  beginRun(userText: string): string {
    if (this.currentRun) {
      throw new Error('已有在途轮次，不能重复开始');
    }
    const run = new Run(userText);
    this.runs.push(run);
    this.emit();
    return run.id;
  }

  /** 追加文本增量到指定轮次的流式助手消息 */
  appendText(runId: string, delta: string): void {
    const run = this.activeRun(runId);
    if (!run) return; // 终局后的迟到事件，安全忽略
    const msg = run.currentAssistant ?? run.startAssistant();
    msg.appendText(delta);
    this.touch(msg);
    this.emit();
  }

  /** 工具参数增量（首次出现时新建卡片，状态 running） */
  appendToolCallArguments(
    runId: string,
    toolCallId: string,
    toolName: string,
    delta: string,
  ): void {
    const run = this.activeRun(runId);
    if (!run) return;
    const target = this.locate(run, toolCallId) ?? this.createToolCall(run, toolCallId, toolName);
    target.part.appendArguments(delta);
    this.touch(target.msg);
    this.emit();
  }

  /** 工具开始执行：参数为权威全量，覆盖此前拼接的增量 */
  openToolCall(
    runId: string,
    toolCallId: string,
    toolName: string,
    argumentsText: string,
    destructive?: boolean,
  ): void {
    const run = this.activeRun(runId);
    if (!run) return;
    const target = this.locate(run, toolCallId) ?? this.createToolCall(run, toolCallId, toolName);
    // ask_user 的提问随 tool_call_start 送达，直接进入等待回答态
    if (toolName === ASK_USER_TOOL) {
      target.part.awaitInput(toolName, argumentsText);
    } else {
      target.part.open(toolName, argumentsText, destructive);
    }
    this.touch(target.msg);
    this.emit();
  }

  /** 高危工具请求确认：落卡片并挂起 */
  awaitToolConfirm(
    runId: string,
    toolCallId: string,
    toolName: string,
    argumentsText: string,
    destructive?: boolean,
  ): void {
    const run = this.activeRun(runId);
    if (!run) return;
    const target = this.locate(run, toolCallId) ?? this.createToolCall(run, toolCallId, toolName);
    target.part.awaitConfirm(toolName, argumentsText, destructive);
    this.touch(target.msg);
    this.emit();
  }

  /**
   * 工具执行完成
   *
   * 允许写入已终局的轮次：中断时本地先收口，内核随后补发的「任务已中断」结果
   * 仍需回填到原卡片上（id 作用于该轮，不会串到新一轮）。
   */
  completeToolCall(runId: string, toolCallId: string, result: ToolOutcome): void {
    const run = this.findRun(runId);
    if (!run) return;
    const target = this.locate(run, toolCallId);
    if (!target) return;
    target.part.complete(result);
    this.touch(target.msg);
    this.emit();
  }

  /**
   * 回填用户决议
   *
   * 只对活动轮次中挂起中的卡片生效；id 不匹配则静默忽略（避免误决议到历史卡片）。
   */
  resolveConfirm(toolCallId: string, ok: boolean): void {
    const run = this.currentRun;
    if (!run) return;
    const target = this.locate(run, toolCallId);
    if (!target || !target.part.isAwaitingConfirm) return;
    target.part.resolveConfirm(ok);
    this.touch(target.msg);
    this.emit();
  }

  /**
   * 回答已提交：仅对等待回答的卡片生效
   *
   * 领域状态必须在 RPC 成功后回填，避免界面先于主进程显示「已回答」。
   */
  resolveAsk(toolCallId: string): void {
    const run = this.currentRun;
    if (!run) return;
    const target = this.locate(run, toolCallId);
    if (!target || !target.part.isAwaitingInput) return;
    target.part.resolveAsk();
    this.touch(target.msg);
    this.emit();
  }

  /**
   * LLM 自动重试：丢弃当前半截输出，改写为可感知的重试提示
   *
   * 后续 text_delta 继续写入同一条消息，用户最终看到的是「提示 + 重试后的输出」；
   * 提示只存在于本地展示，不会回传主进程。
   */
  noteLlmRetry(
    runId: string,
    info: { attempt: number; maxAttempts: number; message: string },
  ): void {
    const run = this.activeRun(runId);
    if (!run) return;
    const msg = run.currentAssistant ?? run.startAssistant();
    msg.resetContent();
    msg.appendText(
      `（${info.message}，正在重试 ${info.attempt}/${info.maxAttempts}）\n\n`,
    );
    this.touch(msg);
    this.emit();
  }

  /** 收口指定轮次的流式助手消息（下个事件会新开一条） */
  closeMessage(runId: string): void {
    const run = this.activeRun(runId);
    if (!run) return;
    const msg = run.currentAssistant;
    if (!msg) return;
    msg.close();
    this.touch(msg);
    this.emit();
  }

  /**
   * 结束本轮：收口消息，失败/中断时挂载错误
   *
   * 已终局或被清空的轮次直接忽略：旧流迟到的 onEnd 不能收口新一轮。
   */
  endRun(runId: string, outcome: RunOutcome): void {
    const run = this.findRun(runId);
    if (!run || !run.isActive) return;
    // 终局后不再存在可决议的挂起卡片：提问按失败收口，确认按中断收口
    for (const assistant of run.assistants) {
      for (const part of assistant.parts) {
        if (part instanceof ToolCallPart) {
          part.cancelAsk();
          part.cancelConfirm();
        }
      }
    }
    const msg = run.currentAssistant ?? run.lastAssistant;
    if (msg) {
      msg.close();
      msg.setError(toRunError(outcome));
      // 优先记录宿主 runId：前端的轮次 id 只在本地有效，主进程按宿主 id 索引
      msg.setRunEvidence(outcome, outcome.hostRunId ?? runId);
      this.touch(msg);
    }
    run.finish(outcome);
    this.emit();
  }

  /** 清空全部轮次 */
  clear(): void {
    this.runs.length = 0;
    this.messageSnapshots.clear();
    this.projectMemoryOversized = false;
    this.emit();
  }

  // ---- 快照 ----

  getSnapshot(): ConversationSnapshot {
    const messages: MessageSnapshot[] = [];
    for (const run of this.runs) {
      messages.push(this.snapshotOf(run.user));
      for (const msg of run.assistants) messages.push(this.snapshotOf(msg));
    }
    return {
      messages,
      pendingConfirmId: this.pendingConfirmId,
      pendingAskId: this.pendingAskId,
      status: this.status,
      projectMemoryOversized: this.projectMemoryOversized,
      mode: this.mode,
      todos: this.todos,
    };
  }

  // ---- 内部 ----

  private snapshotOf(msg: Message): MessageSnapshot {
    const cached = this.messageSnapshots.get(msg.id);
    if (cached) return cached;
    const snap = msg.toSnapshot();
    this.messageSnapshots.set(msg.id, snap);
    return snap;
  }

  private touch(msg: Message): void {
    this.messageSnapshots.delete(msg.id);
  }

  /** 在当前流式助手消息末尾新建工具调用片段 */
  private createToolCall(
    run: Run,
    toolCallId: string,
    toolName: string,
  ): { msg: Message; part: ToolCallPart } {
    const msg = run.currentAssistant ?? run.startAssistant();
    const part = new ToolCallPart({ id: toolCallId, name: toolName });
    msg.addPart(part);
    return { msg, part };
  }

  /** 按 id 查找轮次（含已终局的轮次） */
  private findRun(runId: string): Run | null {
    return this.runs.find((run) => run.id === runId) ?? null;
  }

  /** 按 id 查找仍在进行的轮次；终局后的迟到事件不得写入 */
  private activeRun(runId: string): Run | null {
    const run = this.findRun(runId);
    return run && run.isActive ? run : null;
  }

  /** 在指定轮次内按 id 定位工具调用片段（跨消息，覆盖已收口的消息） */
  private locate(run: Run, toolCallId: string): { msg: Message; part: ToolCallPart } | null {
    for (const msg of run.assistants) {
      const part = msg.findToolCall(toolCallId);
      if (part) return { msg, part };
    }
    return null;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
