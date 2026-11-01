/**
 * RPC 哑管道 transport 工厂（electron-free，DI 可测）
 *
 * 本模块不 import electron：ipc 句柄由调用方注入，测试可注入假 ipc 桩
 * 断言请求信封与帧订阅行为。宿主接入走 preload/index.ts 的
 * exposeRpcTransport() 薄壳（一行调用，签名不变）。
 */

import {
  RPC,
  type RpcRequestEnvelope,
  type RpcResponse,
  type StreamFrame,
  type Transport,
} from '../protocol.js';
import { createTraceId } from '../inspector/core/trace-id.js';
import { createPreloadInspector } from '../inspector/capture/renderer.js';

/**
 * IpcRenderer 的结构子集（invoke / on / removeListener / send）。
 * invoke / on / removeListener 承载 RPC 链路；send 供 inspector 事件上报
 * （dev 守卫内使用，见 inspector/capture/renderer.ts）。
 */
export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  // 监听回调的载荷形状因通道而异，rest 参数放宽为 any[] 以兼容具体监听器（逆变）
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeListener(channel: string, listener: (event: unknown, ...args: any[]) => void): void;
  send(channel: string, ...args: unknown[]): void;
}

/**
 * 创建哑管道 transport：单通道 invoke + 流帧订阅。
 *
 * invoke 发出时生成 traceId 写入请求信封（F1/D14）；响应信封原样返回——
 * main 回带的 traceId 被结构化类型吞掉，渲染端 client 无感知（D12）。
 *
 * inspector 埋点仅在 dev 生效（字面量守卫，构建期可折叠为死代码；D6/F25）。
 */
export function createRpcTransport(ipc: IpcRendererLike): Transport {
  const inspector =
    process.env.NODE_ENV !== 'production' ? createPreloadInspector(ipc) : null;

  return {
    invoke(service, method, args) {
      const traceId = createTraceId();
      inspector?.onInvokeStart({ traceId, service, method, args });
      const req: RpcRequestEnvelope = { service, method, args, traceId };
      return ipc.invoke(RPC.INVOKE, req).then((res) => {
        inspector?.onInvokeEnd(traceId, service, method, res as RpcResponse<unknown>);
        return res as RpcResponse<unknown>;
      });
    },

    onStream(cb) {
      const listener = (_event: unknown, frame: StreamFrame) => cb(frame);
      ipc.on(RPC.STREAM, listener);
      return () => {
        ipc.removeListener(RPC.STREAM, listener);
      };
    },
  };
}
