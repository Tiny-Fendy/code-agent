/**
 * 面板自定义协议（import electron，仅 dev 分支引用）
 *
 * 加载链路（D5.1 / D13 / D15）：
 * - registerInspectorSchemePrivileges：app ready 之前注册 rpc-inspector 为 privileged
 * - ensureProtocolHandler：一次性注册 protocol.handle，从内存 HTML 字符串服务 `rpc-inspector://panel`
 * - resolvePanelPreload：定位面板 preload 产物（D24）
 */

import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { app, protocol } from 'electron';
import { PANEL_HTML } from './page/html.js';

export const PANEL_SCHEME = 'rpc-inspector';
export const PANEL_URL = `${PANEL_SCHEME}://panel`;

let protocolRegistered = false;

/** app ready 之前调用：把 rpc-inspector 注册为 privileged scheme（F21/D13） */
export function registerInspectorSchemePrivileges(): void {
  if (process.env.NODE_ENV === 'production') return;
  protocol.registerSchemesAsPrivileged([
    { scheme: PANEL_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } },
  ]);
}

/**
 * 定位面板 preload：从消费应用根解析 main 入口，再上溯到 dist 根拼 preload 路径（D24）
 *
 * 不用 import.meta.url —— 该写法在 CJS 产物中不可编译；以 app.getAppPath() 为基准，
 * ESM（dist/main）与 CJS（dist/cjs/main）两种布局都能收敛到各自的 dist 根。
 */
export function resolvePanelPreload(): string {
  const requireFromApp = createRequire(join(app.getAppPath(), 'package.json'));
  const mainEntry = requireFromApp.resolve('@code-agent/rpc/main');
  let dir = dirname(mainEntry);
  while (basename(dir) !== 'dist') {
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`无法从 ${mainEntry} 定位 dist 目录`);
    dir = parent;
  }
  return join(dir, 'inspector', 'panel', 'preload.cjs');
}

/** protocol.handle 一次性注册：仅服务 panel 路径，其余 404（F21） */
export function ensureProtocolHandler(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;
  protocol.handle(PANEL_SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'panel') {
      return new Response(PANEL_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return new Response('not found', { status: 404 });
  });
}
