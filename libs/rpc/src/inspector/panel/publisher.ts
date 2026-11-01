/**
 * 面板事件订阅与广播（import electron，仅 dev 分支引用）
 *
 * - 订阅表（webContents → 退订函数）与 control 注册标志只在本模块维护
 * - subscribe 先登记订阅再同步回快照：同一 tick 内不会有新事件插入，快照与增量恰好衔接
 * - clear 清空 tracer 并广播
 */

import { ipcMain, type WebContents } from 'electron';
import { INSPECTOR_CONTROL, INSPECTOR_EVENT } from '../core/channels.js';
import type { RpcTracer } from '../core/tracer.js';

interface PanelSubscription {
  sender: WebContents;
  off: () => void;
}

const subscribers = new Map<number, PanelSubscription>();
let controlRegistered = false;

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
export function ensureControlHandler(tracer: RpcTracer): void {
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
