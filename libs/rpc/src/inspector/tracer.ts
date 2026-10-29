/**
 * 事件环形缓冲 + 订阅（electron-free）
 *
 * main 进程持有唯一单例（main-tracer.ts），聚合本进程 dispatch / emitter 事件
 * 与各窗口 preload 上报事件（spec F11–F14）。
 */

import type { RpcTraceEvent } from './types.js';

export type RpcTraceListener = (event: RpcTraceEvent) => void;

export class RpcTracer {
  private buffer: RpcTraceEvent[] = [];
  private subscribers = new Set<RpcTraceListener>();

  constructor(private readonly capacity = 1000) {}

  /** 记录事件：超容量丢弃最旧；随后同步通知全部订阅者 */
  record(event: RpcTraceEvent): void {
    if (this.buffer.length >= this.capacity) this.buffer.shift();
    this.buffer.push(event);
    for (const cb of this.subscribers) cb(event);
  }

  /** 订阅新事件，返回退订函数 */
  subscribe(cb: RpcTraceListener): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  /** 快照（返回内部数组只读视图，面板 subscribe 时一次性拉取） */
  getEvents(): readonly RpcTraceEvent[] {
    return this.buffer;
  }

  clear(): void {
    this.buffer.length = 0;
  }
}
