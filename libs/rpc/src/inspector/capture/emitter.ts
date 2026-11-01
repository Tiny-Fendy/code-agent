/**
 * main 侧 traceEmitter 包装（electron-free，可单测）
 *
 * 每个流帧先 record（main 侧时间戳 / endStatus）再原样投递，
 * 使面板可见性与业务投递解耦；窗口销毁只影响投递，不影响记录（D3.2）。
 * 事件形状由 events.ts 单一构造（D18），这里只负责「来源 + 先后顺序」。
 */

import { RPC, type RpcRequestEnvelope } from '../../protocol.js';
import type { StreamEmitter } from '../../main/Router.js';
import type { InvokeSenderLike } from '../../main/dispatch-handler.js';
import { frameEvent, type TraceOrigin } from '../core/events.js';
import type { RpcTraceEvent } from '../core/types.js';

/** main 侧埋点所需的最小调用信息（traceId 已在信封层确保存在） */
export type TraceTarget = Pick<RpcRequestEnvelope, 'service' | 'method'> & { traceId: string };

export function createTraceEmitter(
  record: (event: RpcTraceEvent) => void,
  sender: InvokeSenderLike,
  target: TraceTarget,
): StreamEmitter {
  const origin: TraceOrigin = {
    ...target,
    side: 'main',
    webContentsId: sender.id,
  };

  return {
    send(frame) {
      record(frameEvent(frame, origin));
      if (sender.isDestroyed()) return;
      sender.send(RPC.STREAM, frame);
    },
  };
}
