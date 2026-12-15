/**
 * 消息实体
 *
 * 一条消息 = 一串按原始顺序穿插的片段（文本 / 工具调用）。
 * 用 parts 而不是 content + toolCalls 两个字段：一轮响应里文本与工具调用会
 * 交替出现（先说明 → 调工具 → 继续说明），拆字段会丢失穿插顺序。
 *
 * 本类只管自身片段，跨消息的工具查找由聚合负责。
 */

import { TextPart, ToolCallPart } from './parts';
import type { Part } from './parts';
import { newMessageId } from './ids';
import type { MessageSnapshot, PartSnapshot } from './snapshot';
import type {
  ChangeSetEvidence,
  RunError,
  RunEvidence,
  VerificationEvidence,
} from './outcome';

export type MessageRole = 'user' | 'assistant';

export class Message {
  readonly id: string;
  readonly role: MessageRole;
  readonly parts: Part[] = [];
  /** 是否仍在流式输出中 */
  streaming: boolean;
  error?: RunError;
  /** 本轮验证证据（终局挂到本轮最后一条助手消息上） */
  verification?: VerificationEvidence;
  /** 本轮是否有文件改动（与终局一同挂载） */
  filesChanged?: boolean;
  /** 所属轮次 id（Run 详情入口） */
  runId?: string;
  /** 本轮变更集（决定是否显示「查看变更」入口） */
  changeSet?: ChangeSetEvidence;

  private constructor(role: MessageRole, streaming: boolean, id?: string) {
    this.id = id ?? newMessageId();
    this.role = role;
    this.streaming = streaming;
  }

  /** 用户消息（承载本轮输入文本） */
  static user(text: string, id?: string): Message {
    const msg = new Message('user', false, id);
    msg.parts.push(new TextPart(text));
    return msg;
  }

  /** 流式助手消息（事件到达前先建，给用户「思考中」即时反馈） */
  static streamingAssistant(id?: string): Message {
    return new Message('assistant', true, id);
  }

  /** 是否助手消息 */
  get isAssistant(): boolean {
    return this.role === 'assistant';
  }

  /** 首个文本片段的文本（用户消息用于重试回填） */
  get text(): string {
    for (const part of this.parts) {
      if (part instanceof TextPart) return part.value;
    }
    return '';
  }

  /** 追加文本：末尾已是文本片段则续写，否则新开一段 */
  appendText(delta: string): void {
    const last = this.parts[this.parts.length - 1];
    if (last instanceof TextPart) {
      last.append(delta);
      return;
    }
    this.parts.push(new TextPart(delta));
  }

  /** 本消息内按 id 查找工具调用片段 */
  findToolCall(toolCallId: string): ToolCallPart | null {
    for (const part of this.parts) {
      if (part instanceof ToolCallPart && part.id === toolCallId) return part;
    }
    return null;
  }

  /** 追加片段（工具调用首次出现时） */
  addPart(part: Part): void {
    this.parts.push(part);
  }

  /** 清空已产生的片段（自动重试前丢弃半截输出） */
  resetContent(): void {
    this.parts.length = 0;
  }

  /** 收口流式状态 */
  close(): void {
    this.streaming = false;
  }

  /** 挂载消息级错误；传 null 清除 */
  setError(error: RunError | null): void {
    if (error) {
      this.error = error;
    } else {
      delete this.error;
    }
  }

  /** 挂载本轮终局证据（验证记录、文件改动信号与变更集） */
  setRunEvidence(evidence: RunEvidence, runId?: string): void {
    if (runId) this.runId = runId;
    if (evidence.verification) this.verification = evidence.verification;
    if (evidence.filesChanged) this.filesChanged = true;
    if (evidence.changeSet) this.changeSet = evidence.changeSet;
  }

  toSnapshot(): MessageSnapshot {
    const parts: PartSnapshot[] = this.parts.map((p) => p.toSnapshot());
    return {
      id: this.id,
      role: this.role,
      parts,
      streaming: this.streaming,
      ...(this.error ? { error: this.error } : {}),
      ...(this.verification ? { verification: this.verification } : {}),
      ...(this.filesChanged ? { filesChanged: true } : {}),
      ...(this.runId ? { runId: this.runId } : {}),
      ...(this.changeSet ? { changeSet: this.changeSet } : {}),
    };
  }
}
