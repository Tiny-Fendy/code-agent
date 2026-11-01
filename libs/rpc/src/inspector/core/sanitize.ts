/**
 * 上报事件校验（不可信入口，electron-free）
 *
 * preload 上报经 IPC 到达 main 时，运行期没有任何类型约束；而面板会把这些
 * 字段拼进 HTML。故在写入聚合器之前按事件模型逐字段重建：
 * - 必填字段非法 → 整条事件丢弃
 * - 可选字段非法 → 忽略该字段
 * - 未声明字段 → 一律不保留（不原样透传）
 */

import type {
  RpcRequestEvent,
  RpcResponseEvent,
  RpcStreamEndEvent,
  RpcStreamNextEvent,
  RpcTraceBase,
  RpcTraceEndStatus,
  RpcTraceError,
  RpcTraceEvent,
  RpcTraceSide,
} from './types.js';

const SIDES: readonly string[] = ['renderer', 'main'];
const END_STATUSES: readonly string[] = ['completed', 'failed', 'aborted'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 可选 error：《code / message 都要是字符串》缺失则丢弃，不让半截对象进入事件 */
function errorOf(value: unknown): RpcTraceError | undefined {
  if (!isRecord(value) || !isString(value.code) || !isString(value.message)) return undefined;
  return { code: value.code, message: value.message };
}

/** 公共字段：任一必填字段非法返回 null */
function baseOf(raw: Record<string, unknown>): RpcTraceBase | null {
  const { traceId, side, service, method, timestamp } = raw;
  if (!isString(traceId) || !isString(service) || !isString(method)) return null;
  if (!isString(side) || !SIDES.includes(side)) return null;
  if (!isFiniteNumber(timestamp)) return null;
  return {
    traceId,
    side: side as RpcTraceSide,
    service,
    method,
    timestamp,
    ...(isFiniteNumber(raw.webContentsId) ? { webContentsId: raw.webContentsId } : {}),
  };
}

/** 按 phase 重建事件；该阶段的必填字段缺失或非法返回 null */
function eventOf(base: RpcTraceBase, raw: Record<string, unknown>): RpcTraceEvent | null {
  const { phase, payload } = raw;

  if (phase === 'request') {
    const event: RpcRequestEvent = { ...base, phase, payload };
    return event;
  }

  if (phase === 'response') {
    if (typeof raw.ok !== 'boolean') return null;
    const event: RpcResponseEvent = { ...base, phase, ok: raw.ok };
    if (payload !== undefined) event.payload = payload;
    if (isFiniteNumber(raw.duration)) event.duration = raw.duration;
    if (isString(raw.streamId)) event.streamId = raw.streamId;
    const error = errorOf(raw.error);
    if (error) event.error = error;
    return event;
  }

  if (!isString(raw.streamId)) return null;

  if (phase === 'stream-next') {
    const event: RpcStreamNextEvent = { ...base, phase, streamId: raw.streamId, payload };
    return event;
  }

  if (phase === 'stream-end') {
    if (!isString(raw.endStatus) || !END_STATUSES.includes(raw.endStatus)) return null;
    const endStatus = raw.endStatus as RpcTraceEndStatus;
    const error = endStatus === 'failed' ? errorOf(raw.error) : undefined;
    const event: RpcStreamEndEvent = {
      ...base,
      phase,
      streamId: raw.streamId,
      endStatus,
      // 与 events.ts 的构造保持一致：completed 即成功，仅 failed 携带错误
      ok: endStatus === 'completed',
      ...(error ? { error } : {}),
    };
    return event;
  }

  return null;
}

/** 校验并重建一条上报事件；非法输入返回 null（调用方直接丢弃） */
export function sanitizeTraceEvent(raw: unknown): RpcTraceEvent | null {
  if (!isRecord(raw)) return null;
  const base = baseOf(raw);
  if (!base) return null;
  return eventOf(base, raw);
}
