/**
 * 会话聚合根
 *
 * 职责：持有全部轮次、守住业务不变量、对外导出只读快照与订阅。
 * 约束：
 * - 所有方法同步返回，不含任何 I/O
 * - 依赖零外部包（不认识 AgentEvent / SendResult，翻译在 application/intake）
 * - 快照按消息级缓存：未变更的消息复用旧快照对象，配合 React.memo 做到只重渲变更消息
 */

import { Turn } from './Turn';
import { ToolCallPart } from './parts';
import type { Message } from './Message';
import type { ConversationSnapshot, MessageSnapshot } from './snapshot';
import {
  toTurnError,
  type ConversationStatus,
  type ToolOutcome,
  type TurnOutcome,
} from './outcome';

export interface ConversationInit {
  id?: string;
  /** History 预留：从持久化轮次恢复（当前恒为空） */
  initialTurns?: Turn[];
}

export class Conversation {
  private sessionId: string;

  /** 真实会话 id（主进程 Session 的 sessionId；未绑定时为占位值） */
  get id(): string {
    return this.sessionId;
  }

  private readonly turns: Turn[] = [];
  private readonly listeners = new Set<() => void>();
  /** 消息级快照缓存：touch 后失效 */
  private readonly messageSnapshots = new Map<string, MessageSnapshot>();

  constructor(init: ConversationInit = {}) {
    this.sessionId = init.id ?? 'default';
    if (init.initialTurns) this.turns.push(...init.initialTurns);
  }

  /**
   * 绑定主进程返回的真实 sessionId
   *
   * 只允许在首轮开始前绑定：轮次开始后 id 参与消息缓存键，变更会破坏快照一致性。
   */
  bindSessionId(sessionId: string): void {
    if (this.turns.length > 0 || this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.emit();
  }

  // ---- 查询 ----

  /** 当前活动轮次（无终局的那一轮） */
  private get currentTurn(): Turn | null {
    const last = this.turns[this.turns.length - 1];
    return last && last.isActive ? last : null;
  }

  /** 是否有在途轮次 */
  get isStreaming(): boolean {
    return this.currentTurn !== null;
  }

  /**
   * 会话阶段（派生而非存储：pendingConfirmId 一归零就回到 streaming）
   */
  get status(): ConversationStatus {
    if (!this.isStreaming) return 'idle';
    return this.pendingConfirmId ? 'awaitingConfirm' : 'streaming';
  }

  /**
   * 当前挂起的工具确认 id
   *
   * 从活动轮次的片段派生而非另存字段：避免状态冗余与不同步。
   * 轮次结束后自然归零（历史卡片残留 awaitingConfirm 态但不可决议）。
   */
  get pendingConfirmId(): string | null {
    const turn = this.currentTurn;
    if (!turn) return null;
    for (const msg of turn.assistants) {
      for (const part of msg.parts) {
        if (part instanceof ToolCallPart && part.isAwaitingConfirm) return part.id;
      }
    }
    return null;
  }

  /** 重试目标：最后一轮的用户输入（无则 null） */
  get retryTarget(): string | null {
    const last = this.turns[this.turns.length - 1];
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
   * 开启新一轮
   *
   * 不变量：同一时刻只允许一轮在途。
   */
  beginTurn(userText: string): void {
    if (this.currentTurn) {
      throw new Error('已有在途轮次，不能重复开始');
    }
    this.turns.push(new Turn(userText));
    this.emit();
  }

  /** 追加文本增量到当前流式助手消息 */
  appendText(delta: string): void {
    const turn = this.currentTurn;
    if (!turn) return; // 终局后的迟到事件，安全忽略
    const msg = turn.currentAssistant ?? turn.startAssistant();
    msg.appendText(delta);
    this.touch(msg);
    this.emit();
  }

  /** 工具参数增量（首次出现时新建卡片，状态 running） */
  appendToolCallArguments(toolCallId: string, toolName: string, delta: string): void {
    const turn = this.currentTurn;
    if (!turn) return;
    const target = this.locate(toolCallId) ?? this.createToolCall(turn, toolCallId, toolName);
    target.part.appendArguments(delta);
    this.touch(target.msg);
    this.emit();
  }

  /** 工具开始执行：参数为权威全量，覆盖此前拼接的增量 */
  openToolCall(toolCallId: string, toolName: string, argumentsText: string): void {
    const turn = this.currentTurn;
    if (!turn) return;
    const target = this.locate(toolCallId) ?? this.createToolCall(turn, toolCallId, toolName);
    target.part.open(toolName, argumentsText);
    this.touch(target.msg);
    this.emit();
  }

  /** 高危工具请求确认：落卡片并挂起 */
  awaitToolConfirm(toolCallId: string, toolName: string, argumentsText: string): void {
    const turn = this.currentTurn;
    if (!turn) return;
    const target = this.locate(toolCallId) ?? this.createToolCall(turn, toolCallId, toolName);
    target.part.awaitConfirm(toolName, argumentsText);
    this.touch(target.msg);
    this.emit();
  }

  /** 工具执行完成 */
  completeToolCall(toolCallId: string, result: ToolOutcome): void {
    const target = this.locate(toolCallId);
    if (!target) return;
    target.part.complete(result);
    this.touch(target.msg);
    this.emit();
  }

  /**
   * 回填用户决议
   *
   * 只对挂起中的卡片生效；id 不匹配则静默忽略（避免误决议到别的在途确认）。
   */
  resolveConfirm(toolCallId: string, ok: boolean): void {
    const target = this.locate(toolCallId);
    if (!target || !target.part.isAwaitingConfirm) return;
    target.part.resolveConfirm(ok);
    this.touch(target.msg);
    this.emit();
  }

  /** 收口当前流式助手消息（下个事件会新开一条） */
  closeMessage(): void {
    const turn = this.currentTurn;
    if (!turn) return;
    const msg = turn.currentAssistant;
    if (!msg) return;
    msg.close();
    this.touch(msg);
    this.emit();
  }

  /** 结束本轮：收口消息，失败/中断时挂载错误 */
  endTurn(outcome: TurnOutcome): void {
    const turn = this.currentTurn;
    if (!turn) return;
    const msg = turn.currentAssistant ?? turn.lastAssistant;
    if (msg) {
      msg.close();
      msg.setError(toTurnError(outcome));
      this.touch(msg);
    }
    turn.finish(outcome);
    this.emit();
  }

  /** 清空全部轮次 */
  clear(): void {
    this.turns.length = 0;
    this.messageSnapshots.clear();
    this.emit();
  }

  // ---- 快照 ----

  getSnapshot(): ConversationSnapshot {
    const messages: MessageSnapshot[] = [];
    for (const turn of this.turns) {
      messages.push(this.snapshotOf(turn.user));
      for (const msg of turn.assistants) messages.push(this.snapshotOf(msg));
    }
    return {
      messages,
      pendingConfirmId: this.pendingConfirmId,
      status: this.status,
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
    turn: Turn,
    toolCallId: string,
    toolName: string,
  ): { msg: Message; part: ToolCallPart } {
    const msg = turn.currentAssistant ?? turn.startAssistant();
    const part = new ToolCallPart({ id: toolCallId, name: toolName });
    msg.addPart(part);
    return { msg, part };
  }

  /** 跨轮次定位工具调用片段（迟到的结果可能指向已收口的消息） */
  private locate(toolCallId: string): { msg: Message; part: ToolCallPart } | null {
    for (const turn of this.turns) {
      for (const msg of turn.assistants) {
        const part = msg.findToolCall(toolCallId);
        if (part) return { msg, part };
      }
    }
    return null;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
