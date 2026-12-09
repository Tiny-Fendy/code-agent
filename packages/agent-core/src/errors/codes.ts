/**
 * 内核错误码
 *
 * 唯一事实源：内核错误码只在本文件声明，contracts 以 `import type` 汇总。
 * 命名 `<域>_<情形>`（小写下划线），一经使用只增不改——改名等同破坏协议。
 */

/** 会话内核错误码 */
export type SessionErrorCode =
  | 'session_busy'
  | 'session_closed'
  | 'session_not_found'
  | 'session_not_initialized';

/** 路径守卫错误码 */
export type PathGuardErrorCode =
  | 'path_invalid'
  | 'path_out_of_root'
  | 'path_git_denied'
  | 'path_agent_denied'
  | 'path_symlink_escape';

/** 内核错误码全集（contracts 的 ErrorCode 以此为上游） */
export type KernelErrorCode = SessionErrorCode | PathGuardErrorCode;
