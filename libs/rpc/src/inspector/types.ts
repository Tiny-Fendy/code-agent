/**
 * Inspector 事件模型（electron-free，纯类型）
 *
 * 事件由 preload（renderer 隔离世界）与 main 进程两侧产生，
 * 经 main 的 RpcTracer 统一聚合；面板按 traceId 分组、按 timestamp 排序。
 */

/** 事件产生侧：preload 隔离世界（renderer）或 main 进程 */
export type RpcTraceSide = 'renderer' | 'main';

/**
 * 事件阶段：
 * - request / response：一次 invoke 的出入口
 * - stream-next / stream-end：流式帧（traceId 经 streamId 映射回填）
 */
export type RpcTracePhase = 'request' | 'response' | 'stream-next' | 'stream-end';

/** 错误信息（与协议 RpcErrorInfo 的结构子集一致，避免 inspector 依赖协议类型） */
export interface RpcTraceError {
  code: string;
  message: string;
}

/** 流的终局三态（与协议 StreamEnd 判别字段一致） */
export type RpcTraceEndStatus = 'completed' | 'failed' | 'aborted';

/** 统一事件结构（spec F9） */
export interface RpcTraceEvent {
  traceId: string;
  /** 流式事件回填的 streamId */
  streamId?: string;
  side: RpcTraceSide;
  phase: RpcTracePhase;
  service: string;
  method: string;
  /** main 聚合时标注的来源窗口（preload 上报事件由 main 补写） */
  webContentsId?: number;
  /** 截断后的载荷（事件产生侧就地截断） */
  payload?: unknown;
  /** Date.now()，跨侧可全局排序 */
  timestamp: number;
  /** response 事件：该侧高精度处理耗时（ms），不跨侧比较 */
  duration?: number;
  ok?: boolean;
  error?: RpcTraceError;
  endStatus?: RpcTraceEndStatus;
}
