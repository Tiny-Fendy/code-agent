/**
 * streamId → {traceId, service, method} 映射（electron-free，仅 preload 侧使用）
 *
 * 建立：invoke 响应携带 `{ __stream: streamId }` 时写入；
 * 清理：stream-end 帧到达时删除（正常流必然清理）。
 * 容量 500 FIFO 淘汰，仅兜底异常流（未收到 end 帧的泄漏映射）。
 */

export interface StreamTraceInfo {
  traceId: string;
  service: string;
  method: string;
}

export class StreamTraceMap {
  private map = new Map<string, StreamTraceInfo>();

  constructor(private readonly capacity = 500) {}

  set(streamId: string, info: StreamTraceInfo): void {
    // 覆盖已有键不触发淘汰（Map.set 保持原插入序位置）
    if (!this.map.has(streamId) && this.map.size >= this.capacity) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(streamId, info);
  }

  get(streamId: string): StreamTraceInfo | undefined {
    return this.map.get(streamId);
  }

  delete(streamId: string): void {
    this.map.delete(streamId);
  }

  get size(): number {
    return this.map.size;
  }
}
