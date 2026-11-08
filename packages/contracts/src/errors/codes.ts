/**
 * 错误码汇总
 *
 * 三层归属（见工程基线 §4.3）：
 * - 内核码由 agent-core 定义，此处只 `import type` 汇总；
 * - 传输码与终端码是线上概念，由本包定义；
 * - 下游（electron-main / web）只能使用这里声明的取值，由类型系统强制。
 *
 * 已用码只增不改：改名或删除等同破坏协议。
 */

import type { KernelErrorCode } from '@code-agent/agent-core';

export type { KernelErrorCode };

/** 传输层保留码，取值与 `libs/rpc` 的 `RPC_ERROR` 保持一致 */
export type TransportErrorCode =
  | 'RPC_SERVICE_NOT_FOUND'
  | 'RPC_METHOD_NOT_FOUND'
  | 'RPC_HANDLER_ERROR';

/** 终端侧错误码：宿主服务与适配层产出 */
export type TerminalErrorCode =
  | 'chat.BUSY'
  | 'chat.CLOSED'
  | 'chat.NOT_INITIALIZED'
  | 'internal_error';

/** 线上错误码全集 */
export type ErrorCode = KernelErrorCode | TransportErrorCode | TerminalErrorCode;
