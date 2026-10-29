/**
 * Electron 薄适配：ipcMain.handle ↔ RpcRouter（无业务逻辑）
 *
 * 分发逻辑见 dispatch-handler.ts（纯函数，可单测）；
 * 本模块只负责把 handler 挂上 ipcMain，并在 dev 下接入 main 埋点聚合
 * （字面量守卫，构建期可折叠为死代码；D6/F25）。
 */

import { ipcMain } from 'electron';
import { RPC } from '../protocol.js';
import { createDispatchHandler, type DispatchSurface } from './dispatch-handler.js';
import { initMainInspector } from '../inspector/main-inspector.js';

export function bindIpc(router: DispatchSurface): void {
  const inspector = process.env.NODE_ENV !== 'production' ? initMainInspector() : null;
  ipcMain.handle(RPC.INVOKE, createDispatchHandler(router, inspector));
}
