/**
 * 主窗口封装
 *
 * 收敛 BrowserWindow 的创建参数、页面加载、开发模式 DevTools 与关闭通知，
 * 让启动编排只关心「开一个窗口 / 窗口已关闭」。
 */

import { BrowserWindow } from 'electron';
import path from 'node:path';
import type { Logger } from '@code-agent/contracts';

export interface MainWindowOptions {
  logger: Logger;
  /** 页面首次加载完成（性能采样用，生产不传） */
  onReady?: () => void;
}

export class MainWindow {
  private readonly win: BrowserWindow;

  constructor({ logger, onReady }: MainWindowOptions) {
    this.win = new BrowserWindow({
      title: 'Code Agent',
      width: 1200,
      height: 800,
      minWidth: 800,
      minHeight: 600,
      webPreferences: {
        // 沙箱要求 preload 为单文件 CJS 且只依赖 electron 内置模块（见 electron.vite.config）
        preload: path.join(import.meta.dirname, '../preload/index.js'),
        // 安全配置
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    this.load();
    this.openDevToolsInDevelopment();

    if (onReady) {
      this.win.webContents.once('did-finish-load', onReady);
    }

    this.win.on('closed', () => {
      logger.info('window closed');
    });
  }

  /** 开发环境加载 Vite dev server，生产环境加载静态文件 */
  private load(): void {
    // electron-vite dev 注入的 dev server 地址变量是 ELECTRON_RENDERER_URL（非 VITE_DEV_SERVER_URL）
    if (process.env.ELECTRON_RENDERER_URL) {
      this.win.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      this.win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
    }
  }

  private openDevToolsInDevelopment(): void {
    if (import.meta.env.MODE === 'development') {
      this.win.webContents.openDevTools();
    }
  }
}
