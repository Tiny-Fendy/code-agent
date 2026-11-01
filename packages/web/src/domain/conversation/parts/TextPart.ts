/**
 * 文本片段
 *
 * 一段连续文本。同一段内到达的多个 text_delta 续写本片段，
 * 只有被工具调用打断后才会新建新片段 —— 以保持原始穿插顺序。
 */

import { Part } from './Part';
import type { PartSnapshot, TextPartSnapshot } from '../snapshot';

export class TextPart extends Part {
  readonly kind = 'text' as const;
  private text = '';

  constructor(initial = '') {
    super();
    this.text = initial;
  }

  /** 当前文本 */
  get value(): string {
    return this.text;
  }

  /** 追加增量文本 */
  append(delta: string): void {
    this.text += delta;
  }

  toSnapshot(): PartSnapshot {
    const snap: TextPartSnapshot = { kind: 'text', text: this.text };
    return snap;
  }
}
