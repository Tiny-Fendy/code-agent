/**
 * 工具调用片段（值对象 + 状态机）
 *
 * 工具卡片的生命周期全部封在本类内，聚合不再关心 status 转移细节：
 *
 *   (delta) ──▶ running ──(start)──▶ running
 *                  │
 *                  ├──(confirm)──▶ awaitingConfirm ──(resolve true)──▶ running
 *                  │                        ├───────(resolve false)──▶ denied
 *                  │                        └───────(轮次终局)───────▶ failed
 *                  ├──(ask_user)──▶ awaitingInput ──(answer)──▶ running
 *                  │                        └──(abort)──────▶ failed
 *                  ├──(result ok)──▶ success
 *                  └──(result fail)─▶ failed
 *
 * 不变量：
 * - denied 是用户决策的终态，迟到的 result 不得覆盖
 * - 只有 awaitingConfirm 能被 resolveConfirm 决议，其余状态决议无效
 */

import { Part } from './Part';
import type { PartSnapshot, ToolCallPartSnapshot, ToolCallSnapshot } from '../snapshot';
import type { ToolCallState, ToolOutcome } from '../outcome';

export interface ToolCallPartInit {
  id: string;
  name: string;
  argumentsText?: string;
  status?: ToolCallState;
  destructive?: boolean;
}

export class ToolCallPart extends Part {
  readonly kind = 'toolCall' as const;
  readonly id: string;

  name: string;
  argumentsText: string;
  status: ToolCallState;
  result?: ToolOutcome;
  /** 工具声明为破坏性：确认卡片据此标注「此操作无法通过回滚撤销」 */
  destructive?: boolean;

  constructor(init: ToolCallPartInit) {
    super();
    this.id = init.id;
    this.name = init.name;
    this.argumentsText = init.argumentsText ?? '';
    this.status = init.status ?? 'running';
    if (init.destructive) this.destructive = true;
  }

  get isAwaitingConfirm(): boolean {
    return this.status === 'awaitingConfirm';
  }

  get isAwaitingInput(): boolean {
    return this.status === 'awaitingInput';
  }

  /** tool_call_delta：参数增量拼接 */
  appendArguments(delta: string): void {
    this.argumentsText += delta;
  }

  /**
   * tool_call_start / tool_call_confirm 携带完整参数对象，视为权威数据：
   * 名称与参数文本整体覆盖，而不是拼接。
   */
  open(name: string, argumentsText: string, destructive?: boolean): void {
    this.name = name;
    this.argumentsText = argumentsText;
    this.status = 'running';
    if (destructive) this.destructive = true;
  }

  /** tool_call_confirm：落卡片并挂起等待用户决议 */
  awaitConfirm(name: string, argumentsText: string, destructive?: boolean): void {
    this.name = name;
    this.argumentsText = argumentsText;
    this.status = 'awaitingConfirm';
    if (destructive) this.destructive = true;
  }

  /** ask_user 的 tool_call_start：落卡片并挂起等待用户回答 */
  awaitInput(name: string, argumentsText: string): void {
    this.name = name;
    this.argumentsText = argumentsText;
    this.status = 'awaitingInput';
  }

  /** tool_call_result：按执行结果收口；denied 不被迟到结果覆盖 */
  complete(result: ToolOutcome): void {
    if (this.status === 'denied') return;
    this.result = result;
    this.status = result.success ? 'success' : 'failed';
  }

  /** 用户决议：仅对挂起中的卡片生效；放行回到 running，拒绝即终态 */
  resolveConfirm(ok: boolean): void {
    if (this.status !== 'awaitingConfirm') return;
    this.status = ok ? 'running' : 'denied';
  }

  /** 回答已提交：仅对等待回答的卡片生效，回到 running 等待工具结果 */
  resolveAsk(): void {
    if (this.status !== 'awaitingInput') return;
    this.status = 'running';
  }

  /** 轮次中止：未作答的提问收口，历史卡片不再停留在等待态 */
  cancelAsk(): void {
    if (this.status !== 'awaitingInput') return;
    this.result = { success: false, content: '', error: '会话已中止，问题未作答' };
    this.status = 'failed';
  }

  /** 轮次终局：未决议的确认收口，历史卡片不再停留在「等待确认」 */
  cancelConfirm(): void {
    if (this.status !== 'awaitingConfirm') return;
    this.result = { success: false, content: '', error: '任务已中断，工具未执行' };
    this.status = 'failed';
  }

  toSnapshot(): PartSnapshot {
    const toolCall: ToolCallSnapshot = {
      id: this.id,
      name: this.name,
      argumentsText: this.argumentsText,
      status: this.status,
      ...(this.result ? { result: { ...this.result } } : {}),
      ...(this.destructive ? { destructive: true } : {}),
    };
    const snap: ToolCallPartSnapshot = { kind: 'toolCall', toolCall };
    return snap;
  }
}
