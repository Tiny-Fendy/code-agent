/**
 * preload 侧埋点（electron-free，DI 接收 ipc 句柄）
 *
 * 职责（D3.1 / F5 / F8）：
 * - invoke 出入口构造 request / response 事件，就地 truncate 后经
 *   `ipc.send(INSPECTOR_UPLOAD, event)` 单向上报 main（fire-and-forget）
 * - **模块级单一 stream tap**：按 ipc 实例只注册一次（WeakMap 持有共享状态），
 *   独立于 transport.onStream 的按订阅者监听——否则 N 个流句柄会重复记录每帧
 * - 流帧按 streamId 查映射回填 traceId / service / method，end 帧后清理映射
 */

import { RPC, type RpcResponse, type StreamFrame } from '../protocol.js';
import { INSPECTOR_UPLOAD } from './channels.js';
import { StreamTraceMap } from './stream-map.js';
import { truncate } from './truncate.js';
import type { RpcTraceEvent } from './types.js';
import type { IpcRendererLike } from '../preload/transport.js';

export interface PreloadInspector {
  onInvokeStart(info: {
    traceId: string;
    service: string;
    method: string;
    args: unknown[];
  }): void;
  onInvokeEnd(
    traceId: string,
    service: string,
    method: string,
    res: RpcResponse<unknown>,
  ): void;
}

/** 每个 ipc 实例的共享状态：映射表 + 已注册 tap 标志（WeakMap 即幂等保证） */
interface SharedState {
  streamMap: StreamTraceMap;
}

const sharedStates = new WeakMap<IpcRendererLike, SharedState>();

/** invoke 响应是否为流句柄引用（`{ __stream: streamId }`） */
function extractStreamId(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const id = (data as { __stream?: unknown }).__stream;
  return typeof id === 'string' ? id : undefined;
}

/** 构造流帧事件并回填 traceId；映射缺失（如 invoke 前已推帧）返回 null */
function toStreamEvent(frame: StreamFrame, state: SharedState): RpcTraceEvent | null {
  const info = state.streamMap.get(frame.streamId);
  if (!info) return null;

  const base: RpcTraceEvent = {
    traceId: info.traceId,
    streamId: frame.streamId,
    side: 'renderer',
    phase: frame.kind === 'next' ? 'stream-next' : 'stream-end',
    service: info.service,
    method: info.method,
    timestamp: Date.now(),
  };

  if (frame.kind === 'next') {
    return { ...base, payload: truncate(frame.value) };
  }

  const end = frame.value;
  return {
    ...base,
    endStatus: end.status,
    ok: end.status === 'completed',
    ...(end.status === 'failed' ? { error: { code: end.error.code, message: end.error.message } } : {}),
  };
}

/** 取（或首次创建）ipc 共享状态；首次创建时注册唯一 tap */
function getSharedState(ipc: IpcRendererLike): SharedState {
  const existing = sharedStates.get(ipc);
  if (existing) return existing;

  const state: SharedState = { streamMap: new StreamTraceMap() };
  sharedStates.set(ipc, state);

  // 单一 tap：与 transport.onStream 的订阅完全无关（D3.1）
  ipc.on(RPC.STREAM, (_event: unknown, frame: StreamFrame) => {
    const event = toStreamEvent(frame, state);
    if (!event) return;
    ipc.send(INSPECTOR_UPLOAD, event);
    if (frame.kind === 'end') state.streamMap.delete(frame.streamId);
  });

  return state;
}

export function createPreloadInspector(ipc: IpcRendererLike): PreloadInspector {
  const state = getSharedState(ipc);
  // 每个 traceId 的发起时刻（performance.now()，仅本侧耗时，不跨侧比较；D8）
  const starts = new Map<string, number>();

  return {
    onInvokeStart({ traceId, service, method, args }) {
      starts.set(traceId, performance.now());
      ipc.send(INSPECTOR_UPLOAD, {
        traceId,
        side: 'renderer',
        phase: 'request',
        service,
        method,
        payload: truncate(args),
        timestamp: Date.now(),
      } satisfies RpcTraceEvent);
    },

    onInvokeEnd(traceId, service, method, res) {
      const start = starts.get(traceId);
      starts.delete(traceId);

      const streamId = res.ok ? extractStreamId(res.data) : undefined;
      // invoke 响应一次性建立 traceId ↔ streamId 映射（帧本身不加 traceId；D9）
      if (streamId !== undefined) state.streamMap.set(streamId, { traceId, service, method });

      ipc.send(INSPECTOR_UPLOAD, {
        traceId,
        side: 'renderer',
        phase: 'response',
        service,
        method,
        timestamp: Date.now(),
        ...(start === undefined ? {} : { duration: performance.now() - start }),
        ok: res.ok,
        // 响应数据（失败时为 error）：面板把「请求参数 + 响应数据」收进同一次调用的详情
        payload: truncate(res.ok ? res.data : res.error),
        ...(res.ok ? {} : { error: { code: res.error.code, message: res.error.message } }),
        ...(streamId === undefined ? {} : { streamId }),
      } satisfies RpcTraceEvent);
    },
  };
}
