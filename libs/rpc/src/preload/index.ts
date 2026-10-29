/**
 * Preload 哑管道（@code-agent/rpc/preload，D3）
 *
 * contextBridge 只快照 own properties，动态 Proxy 的 get 陷阱跨不过桥，
 * 因此类型化 Proxy 客户端放在渲染层（@code-agent/rpc/renderer）；
 * preload 只暴露两个与业务无关的原子函数：
 * - invoke:   单通道分发，载荷为 { service, method, args, traceId }
 * - onStream: 订阅主进程流式帧推送
 *
 * 新增任何服务方法，本模块零改动；宿主的 preload 入口只需调用一次 exposeRpcTransport()。
 * transport 实现见 transport.ts（electron-free DI 工厂，可注入假 ipc 单测）。
 */

import { contextBridge, ipcRenderer } from 'electron';
import { createRpcTransport } from './transport.js';

export { createRpcTransport, type IpcRendererLike } from './transport.js';

/** 把哑管道 transport 暴露到渲染层全局（window.transport） */
export function exposeRpcTransport(): void {
  contextBridge.exposeInMainWorld('transport', createRpcTransport(ipcRenderer));
}
