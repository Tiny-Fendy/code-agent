/**
 * 跨进程错误形状
 *
 * 内核的 `Error` 不进 RPC，线上的 `WireError` 不进内核。
 * 不含 `stack`、绝对路径与凭据；`details` 只放可安全外传的标量。
 */

import type { ErrorCode } from './codes.js';

export interface WireError {
  readonly code: ErrorCode;
  readonly message: string;
  /** 由产生错误的一方决定，UI 不自行推断 */
  readonly retryable: boolean;
  /** 仅允许可安全外传的标量 */
  readonly details?: Record<string, string | number | boolean>;
}
