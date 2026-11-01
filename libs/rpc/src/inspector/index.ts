/**
 * Inspector 纯逻辑模块汇总（@code-agent/rpc/inspector）
 *
 * 全部不 import electron（含类型层），可被自定义面板、测试、
 * 未来纯 Node 消费者复用（D1 / D7）。
 */

export { RpcTracer, type RpcTraceListener } from './tracer.js';
export { truncate } from './truncate.js';
export { sanitizeTraceEvent } from './sanitize.js';
export { createTraceId } from './trace-id.js';
export { StreamTraceMap, type StreamTraceInfo } from './stream-map.js';
export { INSPECTOR_UPLOAD, INSPECTOR_EVENT, INSPECTOR_CONTROL } from './channels.js';
export type {
  RpcTraceEvent,
  RpcTraceSide,
  RpcTracePhase,
  RpcTraceError,
  RpcTraceEndStatus,
  RpcTraceBase,
  RpcRequestEvent,
  RpcResponseEvent,
  RpcStreamNextEvent,
  RpcStreamEndEvent,
} from './types.js';
