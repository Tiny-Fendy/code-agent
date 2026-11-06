/**
 * ID 生成端口与默认实现
 *
 * 默认使用 UUID v4；测试或外部导入场景可注入固定序列。
 */

import { randomUUID } from 'node:crypto';
import type { SessionId, TurnId } from '@code-agent/contracts';
import type { Clock, IdFactory } from './ports.js';

/** 默认时钟（真实时间，毫秒） */
export const systemClock: Clock = { now: () => Date.now() };

/** 默认 ID 工厂（UUID v4，带类型前缀便于日志识别） */
export const defaultIdFactory: IdFactory = {
  nextSessionId: () => `s-${randomUUID()}` as SessionId,
  nextTurnId: () => `t-${randomUUID()}` as TurnId,
};

/** 递增 ID 工厂（测试用，输出稳定且可预测） */
export function createSequentialIdFactory(prefix = 'id'): IdFactory {
  let seq = 0;
  return {
    nextSessionId: () => `${prefix}-s${++seq}` as SessionId,
    nextTurnId: () => `${prefix}-t${++seq}` as TurnId,
  };
}
