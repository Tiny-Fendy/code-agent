/**
 * 面板窗口 preload（CJS 产物：tsc module NodeNext 将 preload.cts 编为 preload.cjs）
 *
 * sandbox: true 的 preload 必须为 CJS（Electron 的 ESM preload 要求 .mjs + sandbox:false），
 * 故用 .cts 源；CJS 不能 require 包内 ESM，两个通道字符串内联字面量，
 * 单源见 src/inspector/core/channels.ts（D5.4 / D16）。
 */

import { contextBridge, ipcRenderer } from 'electron';

// 与 channels.ts 的 INSPECTOR_EVENT / INSPECTOR_CONTROL 保持一致（无法 import）
const INSPECTOR_EVENT = 'rpc:__inspector:event';
const INSPECTOR_CONTROL = 'rpc:__inspector:control';

export interface InspectorBridgePayload {
  type: 'snapshot' | 'event' | 'cleared';
}

/** 面板页面可用最小控制面：页面无任何 Node 能力（F22） */
contextBridge.exposeInMainWorld('__rpcInspector', {
  onEvent(cb: (payload: unknown) => void): () => void {
    const listener = (_event: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(INSPECTOR_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(INSPECTOR_EVENT, listener);
    };
  },
  subscribe(): void {
    ipcRenderer.send(INSPECTOR_CONTROL, { type: 'subscribe' });
  },
  clear(): void {
    ipcRenderer.send(INSPECTOR_CONTROL, { type: 'clear' });
  },
});
