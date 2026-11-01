/**
 * 面板自定义协议（import electron，仅 dev 分支引用）
 *
 * 加载链路（D5.1 / D13 / D15）：
 * - registerInspectorSchemePrivileges：app ready 之前注册 rpc-inspector 为 privileged
 * - ensureProtocolHandler：一次性注册 protocol.handle，从内存 HTML 字符串服务 `rpc-inspector://panel`
 * - resolvePanelPreload：定位面板 preload 产物（D5.4）
 */

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { protocol } from 'electron';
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

/** 定位面板 preload：经包自引用解析 main 入口，再上溯包根拼 dist 路径（D5.4） */
export function resolvePanelPreload(): string {
  const requireFromHere = createRequire(import.meta.url);
  const mainEntry = requireFromHere.resolve('@code-agent/rpc/main');
  const packageRoot = resolve(dirname(mainEntry), '..', '..');
  return join(packageRoot, 'dist', 'inspector', 'panel', 'preload.cjs');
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
