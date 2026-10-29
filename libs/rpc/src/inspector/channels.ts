/**
 * Inspector 专用通道常量（electron-free，D16）
 *
 * 刻意不进 protocol.ts 的 RPC 对象：RPC 被全链路静态 import，
 * 其字符串必进生产 bundle；本模块仅被 dev 守卫分支引用，随 tree-shake 消除。
 *
 * 例外：panel/preload.cts 因 CJS↔ESM 隔离无法 import 本模块（D5.4），
 * 内联 INSPECTOR_EVENT / INSPECTOR_CONTROL 字面量，注释指回这里。
 */

/** preload → main：trace 事件上报（ipcRenderer.send，fire-and-forget） */
export const INSPECTOR_UPLOAD = 'rpc:__inspector:upload';

/** main → 面板：事件推送（snapshot / event / cleared） */
export const INSPECTOR_EVENT = 'rpc:__inspector:event';

/** 面板 → main：控制消息（subscribe / clear） */
export const INSPECTOR_CONTROL = 'rpc:__inspector:control';
