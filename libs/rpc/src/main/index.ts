/**
 * 主进程面（@code-agent/rpc/main）
 *
 * - RpcRouter / createRpcStream：纯逻辑核心，不依赖 Electron，可独立单测
 * - bindIpc：Electron 薄适配层（ipcMain.handle ↔ Router.dispatch）
 * - Inspector：面板窗口与聚合源（dev 生效，函数内置守卫；D5 / F21）
 */

export {
  RpcRouter,
  createRpcStream,
  type RpcRouterOptions,
  type ServerRpcStream,
  type StreamEmitter,
} from './Router.js';
export { bindIpc } from './bindIpc.js';
export { getMainTracer } from '../inspector/capture/main-tracer.js';
export { registerInspectorSchemePrivileges, openInspectorPanel } from '../inspector/panel/index.js';
