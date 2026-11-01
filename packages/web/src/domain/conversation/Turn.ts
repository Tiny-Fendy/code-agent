/**
 * 轮次实体
 *
 * 一轮 = 一次用户输入 + 该输入引发的全部助手消息。
 * 为什么是「多条助手消息」：一轮里 LLM 可能多次调用工具并分多步输出，
 * 每步以 message_complete 收口，因此一轮会累积 N 条 assistant 消息。
 */

import { Message } from './Message';
import { newTurnId } from './ids';
import type { TurnOutcome } from './outcome';

export class Turn {
  readonly id: string;
  /** 本轮用户输入 */
  readonly user: Message;
  /** 本轮各步的助手消息（首个为空占位，用于立即反馈「思考中」） */
  readonly assistants: Message[] = [];
  /** 终局；未设置表示本轮仍在进行 */
  outcome?: TurnOutcome;

  constructor(userText: string, id?: string) {
    this.id = id ?? newTurnId();
    this.user = Message.user(userText);
    this.assistants.push(Message.streamingAssistant());
  }

  /** 本轮是否仍在进行（终局未到达） */
  get isActive(): boolean {
    return this.outcome === undefined;
  }

  /** 当前仍处于流式中的助手消息；两步之间（刚收口）为 null */
  get currentAssistant(): Message | null {
    const last = this.assistants[this.assistants.length - 1];
    return last && last.streaming ? last : null;
  }

  /** 最后一条助手消息（收口错误时挂载点） */
  get lastAssistant(): Message | null {
    return this.assistants[this.assistants.length - 1] ?? null;
  }

  /** 新开一条流式助手消息（上一步已收口后又来事件） */
  startAssistant(): Message {
    const msg = Message.streamingAssistant();
    this.assistants.push(msg);
    return msg;
  }

  /** 记录终局 */
  finish(outcome: TurnOutcome): void {
    this.outcome = outcome;
  }
}
