/**
 * main 侧 traceEmitter 包装（electron-free，可单测）
 *
 * 每个流帧先 record（main 侧时间戳 / endStatus）再原样投递，
 * 使面板可见性与业务投递解耦；窗口销毁只影响投递，不影响记录（D3.2）。
 */

import { RPC, type RpcRequestEnvelope, type StreamFrame } from '../protocol.js';
import type { StreamEmitter } from '../main/Router.js';
import type { InvokeSenderLike } from '../main/dispatch-handler.js';
import { truncate } from './truncate.js';
import type { RpcTraceEvent } from './types.js';

/** main 侧埋点所需的最小调用信息（traceId 已在信封层确保存在） */
export type TraceTarget = Pick<RpcRequestEnvelope, 'service' | 'method'> & { traceId: string };

/** 构造流帧事件（main 侧不经映射表：traceId 直接取自请求信封；D2） */
export function toFrameEvent(
  frame: StreamFrame,
  target: TraceTarget,
  webContentsId: number,
): RpcTraceEvent {
  const base: RpcTraceEvent = {
    traceId: target.traceId,
    streamId: frame.streamId,
    side: 'main',
    phase: frame.kind === 'next' ? 'stream-next' : 'stream-end',
    service: target.service,
    method: target.method,
    webContentsId,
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
    ...(end.status === 'failed'
      ? { error: { code: end.error.code, message: end.error.message } }
      : {}),
  };
}

export function createTraceEmitter(
  record: (event: RpcTraceEvent) => void,
  sender: InvokeSenderLike,
  target: TraceTarget,
): StreamEmitter {
  return {
    send(frame) {
      record(toFrameEvent(frame, target, sender.id));
      if (sender.isDestroyed()) return;
      sender.send(RPC.STREAM, frame);
    },
  };
}
