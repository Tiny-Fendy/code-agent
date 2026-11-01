/**
 * 面板窗口生命周期（import electron，仅 dev 分支引用）
 *
 * 幂等：已打开则聚焦，否则创建独立 BrowserWindow 并加载 PANEL_URL（F21/D15）。
 * 窗口实例状态只在本模块维护，装配层不直接读写。
 */

import { BrowserWindow } from 'electron';
import { PANEL_URL, resolvePanelPreload } from './protocol.js';

let panelWindow: BrowserWindow | null = null;

/** 打开面板（幂等：已打开则聚焦） */
export function ensurePanelWindow(): void {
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
