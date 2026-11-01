/**
 * 领域 id 生成
 *
 * 会话内唯一即可，无持久化需求；turn id 保留为将来落盘主键。
 */

let seq = 0;

function next(prefix: string): string {
  seq += 1;
  return `${prefix}_${seq.toString(36)}`;
}

/** 消息 id */
export function newMessageId(): string {
  return next('msg');
}

/** 轮次 id（History 落盘主键的预留位） */
export function newTurnId(): string {
  return next('turn');
}
