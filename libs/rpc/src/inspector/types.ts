/**
 * Inspector 事件模型（electron-free，纯类型）
 *
 * 事件由 preload（renderer 隔离世界）与 main 进程两侧产生，
 * 经 main 的 RpcTracer 统一聚合；面板按 traceId 分组、按 timestamp 排序。
 *
 * 事件是「一次观测」而非协议对象：协议回答"传输了什么"，事件回答
 * "哪一侧在什么时候看到了什么"（D18）。按 phase 判别联合，使每个阶段
 * 只携带它真实拥有的字段，避免扁平可选字段bag 造成的非法组合。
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

/** 各阶段事件的公共字段：身份、方向与时刻 */
export interface RpcTraceBase {
  traceId: string;
  side: RpcTraceSide;
  service: string;
  method: string;
  /** main 聚合时标注的来源窗口（preload 上报事件由 main 补写） */
  webContentsId?: number;
  /** Date.now()，跨侧可全局排序 */
  timestamp: number;
}

/** invoke 发起：payload 为截断后的 args */
export interface RpcRequestEvent extends RpcTraceBase {
  phase: 'request';
  payload: unknown;
}

/** invoke 响应：payload 为截断后的 data（失败时为 error） */
export interface RpcResponseEvent extends RpcTraceBase {
  phase: 'response';
  ok: boolean;
  /** main 侧不重复存响应数据（面板以 renderer 副本为准，D18） */
  payload?: unknown;
  /** 该侧高精度处理耗时（ms），不跨侧比较 */
  duration?: number;
  error?: RpcTraceError;
  /** 流式调用：响应携带的流句柄 streamId */
  streamId?: string;
}

/** 流数据帧 */
export interface RpcStreamNextEvent extends RpcTraceBase {
  phase: 'stream-next';
  streamId: string;
  payload: unknown;
}

/** 流终局帧（completed / failed / aborted） */
export interface RpcStreamEndEvent extends RpcTraceBase {
  phase: 'stream-end';
  streamId: string;
  endStatus: RpcTraceEndStatus;
  ok: boolean;
  error?: RpcTraceError;
}

/** 统一事件联合（spec F9） */
export type RpcTraceEvent =
  | RpcRequestEvent
  | RpcResponseEvent
  | RpcStreamNextEvent
  | RpcStreamEndEvent;
