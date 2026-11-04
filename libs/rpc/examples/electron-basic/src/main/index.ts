import { app, BrowserWindow, Menu } from 'electron';
import { join } from 'node:path';
import {
  RpcRouter,
  bindIpc,
  createRpcStream,
  registerInspectorSchemePrivileges,
  openInspectorPanel,
} from '@code-agent/rpc/main';
import type { MainServices, CountdownEvent } from '../shared/contracts';

// Inspector 协议特权必须在 app ready 之前注册（仅 dev 生效，生产构建里是 no-op）
registerInspectorSchemePrivileges();

const router = new RpcRouter<MainServices>({ serviceKeys: ['echo', 'countdown'] });

router.registerService('echo', {
  hello: async (name: string) => `hello ${name}`,
});

router.registerService('countdown', {
  countdown(from: number) {
    // 推模式：服务自己决定何时 emit / end
    const stream = createRpcStream<CountdownEvent, void>();
    let value = from;

    const timer = setInterval(() => {
      if (value <= 0) {
        clearInterval(timer);
        stream.end();
        return;
      }
      stream.emit({ type: 'tick', data: { value: value-- } });
    }, 500);

    // 渲染层 abort() 时停掉计时器（取消是终局，不是异常）
    stream.onAbort(() => clearInterval(timer));
    return stream;
  },
});

// ipcMain.handle(RPC.INVOKE, …)；dev 下同时启动 Inspector 事件聚合
bindIpc(router);

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 720,
    height: 480,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      // 示例的 preload 直接 require 已构建的 @code-agent/rpc（未打包），需要关闭 sandbox
      sandbox: false,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Developer',
        submenu: [
          { label: 'Open RPC Inspector', click: () => openInspectorPanel() },
        ],
      },
    ]),
  );

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
