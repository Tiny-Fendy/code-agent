/**
 * 主进程启动编排
 *
 * 把 Electron 的各种启动流程（静态路径、应用生命周期、RPC 装配、窗口创建）
 * 收敛在同一个类里；入口 index.ts 只负责创建实例并调用 bootstrap()。
 */

import { app, BrowserWindow, globalShortcut, session } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logger, MainServices } from '@code-agent/contracts';
import {
  RpcRouter,
  bindIpc,
  openInspectorPanel,
  registerInspectorSchemePrivileges,
} from '@code-agent/rpc/main';
import { registerServices } from './rpc/services';
import { MainWindow } from './window/MainWindow';
import { ConsoleLogger, createAppLogger } from './logger';

// 契约键白名单：registerAll 读取 serviceName 的运行时保险（编译期仍由泛型约束）
const SERVICE_KEYS = ['config', 'chat', 'file'] as const satisfies ReadonlyArray<
  keyof MainServices
>;

// React Developer Tools 的 Chrome 扩展 ID（本机 Chrome 商店安装目录按此 ID 组织）
const REACT_DEVTOOLS_ID = 'fmkadmapgofadopljbjfkapdkoienihi';

export class AppBootstrap {
  private logger: Logger = new ConsoleLogger();

  /** 启动应用：注册生命周期，等待 ready 后装配服务并创建窗口 */
  async bootstrap(): Promise<void> {
    this.setupPaths();
    // 日志在其余初始化之前就位：`logs/app-YYYYMMDD.jsonl` 按天轮转
    this.logger = createAppLogger(path.join(app.getPath('userData'), 'logs'));
    // inspector 的自定义 scheme 必须在 app ready 之前注册（F21）；
    // dev 编译期常量分支，生产构建整段消除（F25/F27）
    if (import.meta.env.MODE === 'development') {
      registerInspectorSchemePrivileges();
    }
    this.registerLifecycle();
    await app.whenReady();
    await this.start();
  }

  /**
   * 静态资源路径
   *
   * 包根目录用 import.meta.dirname：ESM 下不写 __dirname，
   * 否则会与 electron-vite 注入的同名 shim 重复声明。
   */
  private setupPaths(): void {
    const distPath = path.join(import.meta.dirname, '../dist');
    process.env.DIST = distPath;
    process.env.VITE_PUBLIC = app.isPackaged
      ? distPath
      : path.join(distPath, 'renderer');
  }

  private registerLifecycle(): void {
    app.on('window-all-closed', () => {
      this.logger.info('window all closed', { platform: process.platform });
      if (process.platform !== 'darwin') {
        app.quit();
      }
    });

    app.on('activate', () => {
      // macOS 点击 dock 且无窗口时重建窗口
      if (BrowserWindow.getAllWindows().length === 0) {
        this.createWindow();
      }
    });
  }

  /** ready 之后：RPC 服务装配 + 开发工具扩展 + 首窗 */
  private async start(): Promise<void> {
    const router = new RpcRouter<MainServices>({ serviceKeys: SERVICE_KEYS });
    await registerServices(router, app.getPath('userData'), this.logger);
    bindIpc(router);

    // 扩展必须在建窗之前加载，窗口的 DevTools 才会出现对应面板
    await this.loadDevToolsExtensionInDevelopment();
    this.createWindow();
    this.registerInspectorShortcutInDevelopment();

    this.logger.info('app ready', {
      mode: import.meta.env.MODE,
      userData: app.getPath('userData'),
    });
  }

  /**
   * 开发环境注册 RPC Inspector 打开快捷键（Cmd/Ctrl+Alt+I）
   *
   * 触发器只负责打开面板，捕获策略由使用者在需要时自行决定；
   * dev 编译期常量分支，生产构建整段消除（F27）。
   */
  private registerInspectorShortcutInDevelopment(): void {
    if (import.meta.env.MODE !== 'development') return;
    globalShortcut.register('CommandOrControl+Alt+I', () => openInspectorPanel());
    app.on('will-quit', () => globalShortcut.unregisterAll());
  }

  /**
   * 开发环境加载 Chrome DevTools 扩展（React DevTools）
   *
   * Electron 不持久化 loadExtension 安装的扩展，每次启动都需重新加载；
   * 路径为本机 Chrome 商店安装目录（当前仅覆盖 macOS Chrome Default profile）。
   * 扩展未安装或加载失败只记录日志，不阻塞启动。
   */
  private async loadDevToolsExtensionInDevelopment(): Promise<void> {
    if (import.meta.env.MODE !== 'development') return;

    const extRoot = path.join(
      os.homedir(),
      'Library/Application Support/Google/Chrome/Default/Extensions',
      REACT_DEVTOOLS_ID,
    );
    try {
      // 目录形如 <版本>_0，numeric 排序保证 10.x > 9.x，取最新版本
      const latest = fs
        .readdirSync(extRoot)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .at(-1);
      if (!latest) throw new Error('extension not installed');
      await session.defaultSession.loadExtension(path.join(extRoot, latest));
      this.logger.info('devtools extension loaded', {
        name: 'React Developer Tools',
        version: latest,
      });
    } catch (error) {
      this.logger.warn('devtools extension skipped', { reason: String(error) });
    }
  }

  private createWindow(): void {
    new MainWindow({
      logger: this.logger,
      // 冷启动采样：只在显式开启时输出一行结果并退出（scripts/perf/cold-start.mjs）
      ...(process.env.CODE_AGENT_PERF === '1'
        ? { onReady: () => this.reportColdStart() }
        : {}),
    });
  }

  /**
   * 冷启动打点（基线 §9.1）
   *
   * 口径：进程启动（Node 的 uptime 起点）→ 窗口首次 did-finish-load。
   * 只做量级判断，不设硬门槛；生产运行不进入此分支。
   */
  private reportColdStart(): void {
    const elapsedMs = process.uptime() * 1000;
    console.log(`PERF_COLD_START_MS=${elapsedMs.toFixed(1)}`);
    // 沙箱冒烟：页面能加载不代表 preload 挂上了桥，桥缺失时调用会全部失败
    const win = BrowserWindow.getAllWindows()[0];
    void win?.webContents
      .executeJavaScript('typeof window.transport')
      .then((kind) => {
        console.log(`PERF_BRIDGE=${String(kind)}`);
      })
      .catch((err: unknown) => {
        console.log(`PERF_BRIDGE=error:${String(err)}`);
      })
      .finally(() => app.quit());
  }
}
