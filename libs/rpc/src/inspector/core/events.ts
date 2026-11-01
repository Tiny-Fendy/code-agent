/**
 * Inspector 事件构造器（事件模型的唯一写入点）
 *
 * 两侧（preload 隔离世界 / main 进程）对同一协议事实只提供「来源 + 去向」，
 * 事件形状、字段与截断策略在此集中实现（D18）：
 * - phase → 字段映射（request / response / stream-next / stream-end）
 * - payload 截断策略统一在构造时执行
 * - 流终局三态 → endStatus / ok / error 的推导只此一份
 * - `{ __stream }` 引用提取（两侧响应都带同一形状）
 *
 * 返回类型与 `types.ts` 的判别联合一一对应：每个构造器只产出自己那一支。
 */

import type { RpcResponse, StreamFrame } from '../../protocol.js';
import { truncate } from './truncate.js';
import type {
  RpcRequestEvent,
  RpcResponseEvent,
  RpcStreamEndEvent,
  RpcStreamNextEvent,
  RpcTraceBase,
  RpcTraceSide,
} from './types.js';

/** 事件的来源：一次调用的身份 + 产生侧；main 侧额外带来源窗口 */
export interface TraceOrigin {
  traceId: string;
  side: RpcTraceSide;
  service: string;
  method: string;
  webContentsId?: number;
}

/** 事件公共字段；phase 与载荷由各构造器补齐 */
function baseEvent(origin: TraceOrigin): RpcTraceBase {
  return {
    traceId: origin.traceId,
    side: origin.side,
    service: origin.service,
    method: origin.method,
    timestamp: Date.now(),
    ...(origin.webContentsId === undefined ? {} : { webContentsId: origin.webContentsId }),
  };
}

/** 响应是否为流句柄引用（`{ __stream: streamId }`） */
export function streamIdOf(res: RpcResponse<unknown>): string | undefined {
  if (!res.ok) return undefined;
  const data = res.data;
  if (typeof data !== 'object' || data === null) return undefined;
  const id = (data as { __stream?: unknown }).__stream;
  return typeof id === 'string' ? id : undefined;
}

/** invoke 发起（args 就地截断） */
export function requestEvent(origin: TraceOrigin, args: unknown): RpcRequestEvent {
  return { ...baseEvent(origin), phase: 'request', payload: truncate(args) };
}

/**
 * invoke 响应。
 * `withPayload: false` 用于 main 侧：面板以 renderer 副本为准（F16），
 * main 侧响应事件只作「主进程已响应」的事实，不重复存一份响应数据。
 */
export function responseEvent(
  origin: TraceOrigin,
  res: RpcResponse<unknown>,
  opts: { duration?: number; withPayload?: boolean } = {},
): RpcResponseEvent {
  const streamId = streamIdOf(res);
  return {
    ...baseEvent(origin),
    phase: 'response',
    ok: res.ok,
    ...(opts.duration === undefined ? {} : { duration: opts.duration }),
    ...(opts.withPayload === false ? {} : { payload: truncate(res.ok ? res.data : res.error) }),
    ...(res.ok ? {} : { error: { code: res.error.code, message: res.error.message } }),
    ...(streamId === undefined ? {} : { streamId }),
  };
}

/** 流帧：next 帧带 payload，end 帧带终局三态 */
export function frameEvent(
  frame: StreamFrame,
  origin: TraceOrigin,
): RpcStreamNextEvent | RpcStreamEndEvent {
  const base = { ...baseEvent(origin), streamId: frame.streamId };
  if (frame.kind === 'next') {
    return { ...base, phase: 'stream-next', payload: truncate(frame.value) };
  }

  const end = frame.value;
  return {
    ...base,
    phase: 'stream-end',
    endStatus: end.status,
    ok: end.status === 'completed',
    ...(end.status === 'failed'
      ? { error: { code: end.error.code, message: end.error.message } }
      : {}),
  };
}
