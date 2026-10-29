/**
 * dispatch 外壳（纯函数，electron-free 可单测）
 *
 * 从 bindIpc 抽出的分发处理逻辑，注入假 router / inspector / event 即可单测：
 * - emitter 精确投递给发起本次 invoke 的窗口（event.sender）
 * - traceId 回带：请求信封携带 traceId 时，响应信封原样附加（F2/D2）
 * - inspector 埋点：dispatch 出入口 record（dev 下由 bindIpc 注入，D3.2）
 *
 * Router 零改动：traceId 在信封层附加，不进 dispatch 签名（D12）。
 */

import type { WebContents } from 'electron';
import {
  RPC,
  type RpcRequestEnvelope,
  type RpcResponseEnvelope,
} from '../protocol.js';
import type { RpcRouter, StreamEmitter } from './Router.js';
import { truncate } from '../inspector/truncate.js';
import type { RpcTraceEvent } from '../inspector/types.js';

/** 只依赖 dispatch 的最小结构：任意契约泛型的 RpcRouter 都可绑定（规避泛型不变性） */
export type DispatchSurface = Pick<RpcRouter, 'dispatch'>;

/** sender 的结构子集（WebContents 天然满足；测试可注入假 sender） */
export interface InvokeSenderLike {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

/** handler 依赖的事件结构子集 */
export interface InvokeEventLike {
  sender: InvokeSenderLike;
}

/**
 * inspector 埋点面（main-inspector 实现）：
 * - record：写入 main 聚合 tracer
 * - wrapEmitter：包装流帧投递，先 record 再 send
 */
export interface DispatchInspector {
  record(event: RpcTraceEvent): void;
  wrapEmitter(
    sender: InvokeSenderLike,
    req: RpcRequestEnvelope & { traceId: string },
  ): StreamEmitter;
}

/** 默认 emitter：无 inspector 时的原样投递 */
function createEmitter(sender: InvokeSenderLike): StreamEmitter {
  return {
    send(frame) {
      // 流泵在 handler 返回后仍持有 sender 引用；窗口关闭后投递静默丢弃
      if (sender.isDestroyed()) return;
      sender.send(RPC.STREAM, frame);
    },
  };
}

/** 流句柄引用（`{ __stream: streamId }`），用于 response 事件标注 streamId */
function extractStreamId(res: RpcResponseEnvelope): string | undefined {
  if (!res.ok) return undefined;
  const data = res.data;
  if (typeof data !== 'object' || data === null) return undefined;
  const id = (data as { __stream?: unknown }).__stream;
  return typeof id === 'string' ? id : undefined;
}

/** 创建 ipcMain.handle(RPC.INVOKE) 的分发处理函数 */
export function createDispatchHandler(
  router: DispatchSurface,
  inspector?: DispatchInspector | null,
) {
  return async (
    event: InvokeEventLike,
    req: RpcRequestEnvelope,
  ): Promise<RpcResponseEnvelope> => {
    const sender = event.sender;
    const traceId = req.traceId;
    // traceId 缺失（非 preload 客户端）时不埋点，避免无主事件污染聚合
    const traced = inspector && traceId !== undefined ? inspector : null;

    if (traced) {
      traced.record({
        traceId: traceId!,
        side: 'main',
        phase: 'request',
        service: req.service,
        method: req.method,
        payload: truncate(req.args),
        webContentsId: sender.id,
        timestamp: Date.now(),
      });
    }

    const emitter = traced
      ? traced.wrapEmitter(sender, { ...req, traceId: traceId! })
      : createEmitter(sender);

    // handler 高精度耗时（本侧实测，不跨侧比较；D8）
    const t0 = process.hrtime.bigint();
    const res = await router.dispatch(req.service, req.method, req.args, emitter);
    const duration = Number(process.hrtime.bigint() - t0) / 1e6;

    if (traced) {
      const streamId = extractStreamId(res);
      traced.record({
        traceId: traceId!,
        side: 'main',
        phase: 'response',
        service: req.service,
        method: req.method,
        webContentsId: sender.id,
        timestamp: Date.now(),
        duration,
        ok: res.ok,
        ...(res.ok ? {} : { error: { code: res.error.code, message: res.error.message } }),
        ...(streamId === undefined ? {} : { streamId }),
      });
    }

    // traceId 回带：可选字段，请求未携带时响应保持原样（不附加多余键）
    return traceId === undefined ? res : { ...res, traceId };
  };
}
