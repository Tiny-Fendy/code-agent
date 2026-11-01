/**
 * 面板窗口 + 自定义协议 + 事件推送（import electron，仅 dev 分支引用）
 *
 * 加载链路（D5.1 / D13 / D15）：
 * - registerInspectorSchemePrivileges：app ready 之前注册 rpc-inspector 为 privileged
 * - openInspectorPanel：幂等创建独立 BrowserWindow，protocol.handle 一次性注册，
 *   从内存 HTML 字符串服务 `rpc-inspector://panel`
 * - 控制通道：subscribe（先登记订阅再回快照）/ clear（清空 tracer 并广播）
 */

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { BrowserWindow, ipcMain, protocol, type WebContents } from 'electron';
import { INSPECTOR_CONTROL, INSPECTOR_EVENT } from './core/channels.js';
import { getMainTracer } from './capture/main-tracer.js';
import { PANEL_HTML } from './panel/html.js';
import type { RpcTracer } from './core/tracer.js';

const SCHEME = 'rpc-inspector';
const PANEL_URL = `${SCHEME}://panel`;

let panelWindow: BrowserWindow | null = null;
let protocolRegistered = false;
let controlRegistered = false;

interface PanelSubscription {
  sender: WebContents;
  off: () => void;
}

const subscribers = new Map<number, PanelSubscription>();

/** app ready 之前调用：把 rpc-inspector 注册为 privileged scheme（F21/D13） */
export function registerInspectorSchemePrivileges(): void {
  if (process.env.NODE_ENV === 'production') return;
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } },
  ]);
}

/** 定位面板 preload：经包自引用解析 main 入口，再上溯包根拼 dist 路径（D5.4） */
function resolvePanelPreload(): string {
  const requireFromHere = createRequire(import.meta.url);
  const mainEntry = requireFromHere.resolve('@code-agent/rpc/main');
  const packageRoot = resolve(dirname(mainEntry), '..', '..');
  return join(packageRoot, 'dist', 'inspector', 'panel', 'preload.cjs');
}

/** protocol.handle 一次性注册：仅服务 panel 路径，其余 404（F21） */
function ensureProtocolHandler(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'panel') {
      return new Response(PANEL_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return new Response('not found', { status: 404 });
  });
}

/** 广播给所有已订阅面板（多面板同开天然支持；D15） */
function broadcastToPanels(message: unknown): void {
  for (const { sender } of subscribers.values()) {
    if (sender.isDestroyed()) continue;
    sender.send(INSPECTOR_EVENT, message);
  }
}

/** 面板订阅：先登记订阅再同步回快照——同一 tick 内不会有新事件插入，快照与增量恰好衔接 */
function subscribePanel(sender: WebContents, tracer: RpcTracer): void {
  const existing = subscribers.get(sender.id);
  if (existing) {
    // 重复订阅（面板暂停后恢复重新拉快照）：沿用既有订阅，只重发快照，不重复登记
    sender.send(INSPECTOR_EVENT, { type: 'snapshot', events: tracer.getEvents() });
    return;
  }

  const off = tracer.subscribe((event) => {
    if (sender.isDestroyed()) return;
    sender.send(INSPECTOR_EVENT, { type: 'event', event });
  });
  subscribers.set(sender.id, { sender, off });

  // 面板关闭即退订（推送前另有 isDestroyed 守卫）
  sender.once('destroyed', () => {
    subscribers.delete(sender.id);
    off();
  });

  sender.send(INSPECTOR_EVENT, { type: 'snapshot', events: tracer.getEvents() });
}

/** 控制通道一次性注册（subscribe / clear） */
function ensureControlHandler(tracer: RpcTracer): void {
  if (controlRegistered) return;
  controlRegistered = true;

  ipcMain.on(INSPECTOR_CONTROL, (event, message: { type?: string }) => {
    if (message?.type === 'subscribe') {
      subscribePanel(event.sender, tracer);
    } else if (message?.type === 'clear') {
      tracer.clear();
      broadcastToPanels({ type: 'cleared' });
    }
  });
}

/** 打开面板（幂等：已打开则聚焦；F21/D15） */
export function openInspectorPanel(): void {
  if (process.env.NODE_ENV === 'production') return;

  const tracer = getMainTracer();
  ensureControlHandler(tracer);
  ensureProtocolHandler();

  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.focus();
    return;
  }

  panelWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    title: 'RPC Inspector',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: resolvePanelPreload(),
      contextIsolation: true,
      sandbox: true,
    },
  });
  panelWindow.on('closed', () => {
    panelWindow = null;
  });
  // 面板是 dev 专属工具：默认打开 DevTools（独立窗口，不挤压面板）
  panelWindow.webContents.openDevTools({ mode: 'detach' });
  void panelWindow.loadURL(PANEL_URL);
}
