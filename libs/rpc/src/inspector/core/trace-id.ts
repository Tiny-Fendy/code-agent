/**
 * traceId 生成（inspector 纯逻辑模块，electron-free）
 *
 * traceId 由发起 invoke 的一侧生成（D14）：Electron 场景在 preload 的
 * transport.invoke 内调用；main 进程只回带、不生成；mock 不生成。
 *
 * 用 globalThis.crypto.randomUUID() 而非 node:crypto：Web Crypto 在
 * Node 20+ / 浏览器 / preload 隔离世界均全局可用，同一份代码三处通用。
 */

export function createTraceId(): string {
  return globalThis.crypto.randomUUID();
}
