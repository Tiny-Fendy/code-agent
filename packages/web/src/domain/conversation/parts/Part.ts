/**
 * 消息片段基类（值对象）
 *
 * 每个片段自己负责状态演进（applyEvent 语义已下沉到具体实现），
 * 并对 presentation 导出只读快照。
 */

import type { PartKind, PartSnapshot } from '../snapshot';

export abstract class Part {
  abstract readonly kind: PartKind;

  /** 导出只读快照；同一片段未变更时应复用旧引用（由聚合缓存） */
  abstract toSnapshot(): PartSnapshot;
}
