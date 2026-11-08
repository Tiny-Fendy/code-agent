/**
 * 会话内核错误
 *
 * 均为可恢复的业务错误：宿主要把它们映射成用户可理解的提示，
 * 而不是当作进程异常。错误信息只含 ID/状态，不携带会话内容（敏感数据）。
 */

import type { SessionId, SessionStatus } from '../types.js';

/** 非 idle 状态下尝试开始新 Run */
export class SessionBusyError extends Error {
  readonly code = 'session_busy' as const;

  constructor(
    readonly sessionId: SessionId,
    readonly status: SessionStatus,
  ) {
    super(`会话 ${sessionId} 当前状态为 ${status}，不能开始新的周转`);
    this.name = 'SessionBusyError';
  }
}

/** 会话已关闭（终态，只读） */
export class SessionClosedError extends Error {
  readonly code = 'session_closed' as const;

  constructor(readonly sessionId: SessionId) {
    super(`会话 ${sessionId} 已关闭，不能继续写入`);
    this.name = 'SessionClosedError';
  }
}

/** 加载时找不到对应会话 */
export class SessionNotFoundError extends Error {
  readonly code = 'session_not_found' as const;

  constructor(readonly sessionId: SessionId) {
    super(`会话 ${sessionId} 不存在`);
    this.name = 'SessionNotFoundError';
  }
}
