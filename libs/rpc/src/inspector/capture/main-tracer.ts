/**
 * main 进程 tracer 单例（electron-free）
 *
 * 聚合唯一在 main：本进程 dispatch / emitter 事件与各窗口 preload 上报事件
 * 共用这一个环形缓冲（spec F13）。
 */

import { RpcTracer } from '../core/tracer.js';

let tracer: RpcTracer | null = null;

export function getMainTracer(): RpcTracer {
  if (!tracer) tracer = new RpcTracer();
  return tracer;
}
