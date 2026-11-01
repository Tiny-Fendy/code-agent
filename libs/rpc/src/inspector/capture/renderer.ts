/**
 * preload 侧埋点（electron-free，DI 接收 ipc 句柄）
 *
 * 职责（D3.1 / F5 / F8）：
 * - invoke 出入口产生 request / response 事件，经 `ipc.send(INSPECTOR_UPLOAD, event)`
 *   单向上报 main（fire-and-forget）
 * - **模块级单一 stream tap**：按 ipc 实例只注册一次（WeakMap 持有共享状态），
 *   独立于 transport.onStream 的按订阅者监听——否则 N 个流句柄会重复记录每帧
 * - 流帧按 streamId 查映射回填 traceId / service / method，end 帧后清理映射
 *
 * 事件形状由 events.ts 单一构造（D18），这里只负责「来源 + 上报」。
 */

import { RPC, type RpcResponse, type StreamFrame } from '../../protocol.js';
import { INSPECTOR_UPLOAD } from '../core/channels.js';
import { frameEvent, requestEvent, responseEvent, streamIdOf, type TraceOrigin } from '../core/events.js';
import { StreamTraceMap } from '../core/stream-map.js';
import type { RpcTraceEvent } from '../core/types.js';
import type { IpcRendererLike } from '../../preload/transport.js';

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

/** 渲染层来源（不带 webContentsId：preload 不知道自己的窗口 id，由 main 补写；F8） */
function rendererOrigin(traceId: string, service: string, method: string): TraceOrigin {
  return { traceId, side: 'renderer', service, method };
}

/** 构造流帧事件并回填 traceId；映射缺失（如 invoke 前已推帧）返回 null */
function toStreamEvent(frame: StreamFrame, state: SharedState): RpcTraceEvent | null {
  const info = state.streamMap.get(frame.streamId);
  if (!info) return null;
  return frameEvent(frame, rendererOrigin(info.traceId, info.service, info.method));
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
      ipc.send(INSPECTOR_UPLOAD, requestEvent(rendererOrigin(traceId, service, method), args));
    },

    onInvokeEnd(traceId, service, method, res) {
      const start = starts.get(traceId);
      starts.delete(traceId);

      // invoke 响应一次性建立 traceId ↔ streamId 映射（帧本身不加 traceId；D9）
      const streamId = streamIdOf(res);
      if (streamId !== undefined) state.streamMap.set(streamId, { traceId, service, method });

      ipc.send(
        INSPECTOR_UPLOAD,
        responseEvent(rendererOrigin(traceId, service, method), res, {
          duration: start === undefined ? undefined : performance.now() - start,
        }),
      );
    },
  };
}
