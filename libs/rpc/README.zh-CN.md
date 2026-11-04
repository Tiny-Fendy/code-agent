# @code-agent/rpc

Electron 主进程与渲染进程之间的类型安全 RPC：unary 调用、服务端流、结构化错误、mock 传输，
以及仅 dev 启用的 Inspector 面板。零业务概念——机制只认识服务、方法与流。

- **Unary**：`client.service.method(args)` → `Promise<T>`
- **Server Streaming**：一次调用 → 0..n 条事件 → 恰好一个终局
  （`completed` / `failed` / `aborted`）
- **preload 无需逐方法接线**：固定单通道，方法靠载荷寻址
- **纯逻辑核心**：Router 不 import Electron，可脱离 Electron 单测
- **ESM + CJS** 双格式产物，类型声明单份

## 子路径导出

| 子路径 | 内容 | 运行环境 |
| --- | --- | --- |
| `@code-agent/rpc/protocol` | 通道常量、信封、帧、`StreamEnd`、`RpcErrorInfo`、`RpcError`、流接口 | 任意（不依赖 Electron） |
| `@code-agent/rpc/main` | `RpcRouter`、`createRpcStream`、`bindIpc`，以及 dev 专用 `registerInspectorSchemePrivileges` / `openInspectorPanel` / `getMainTracer` | Electron 主进程 |
| `@code-agent/rpc/preload` | `exposeRpcTransport()`：向渲染层暴露哑管道 | Electron preload |
| `@code-agent/rpc/renderer` | `createRpcClient`、`RpcStreamImpl`、`RpcClient` / `StreamMethodsOf` 类型 | 渲染层（或带 mock 传输的浏览器） |
| `@code-agent/rpc/mock` | `createMockTransport`、`MockStreamScript`、`mockGate` | 任意（不依赖 Electron） |
| `@code-agent/rpc/inspector` | `RpcTracer`、`truncate`、`sanitizeTraceEvent`、`createTraceId`、`StreamTraceMap`、通道常量、事件类型 | 任意（不依赖 Electron） |

## 安装

```bash
npm install @code-agent/rpc
# 可选 peer 依赖（仅 main / preload 子路径需要）
npm install electron
```

`electron` 是可选 peer 依赖（`>= 32`）；纯逻辑子路径（`protocol` / `renderer` / `mock` /
`inspector`）不会触达它。

## 快速开始

### 1. 契约（共享类型）

```ts
// contracts.ts
import type { RpcStream } from '@code-agent/rpc/protocol';

export type CounterEvent =
  | { type: 'tick'; data: { value: number } };

export interface MainServices {
  echo: { hello(name: string): Promise<string> };
  counter: { countdown(from: number): RpcStream<CounterEvent, void> };
}
```

### 2. 主进程

```ts
import { app, BrowserWindow } from 'electron';
import {
  RpcRouter,
  bindIpc,
  createRpcStream,
  registerInspectorSchemePrivileges,
  openInspectorPanel,
} from '@code-agent/rpc/main';
import type { MainServices } from './contracts';

// 必须在 app.whenReady() 之前调用（仅 dev 生效，生产构建中为 no-op）
registerInspectorSchemePrivileges();

const router = new RpcRouter<MainServices>();

router.registerService('echo', {
  hello: async (name) => `hello ${name}`,
});

router.registerService('counter', {
  countdown(from) {
    // 推模式：由服务在任意时机主动 emit / end
    const stream = createRpcStream<CounterEvent, void>();
    let value = from;
    const timer = setInterval(() => {
      if (value <= 0) {
        clearInterval(timer);
        stream.end();
        return;
      }
      stream.emit({ type: 'tick', data: { value: value-- } });
    }, 500);
    stream.onAbort(() => clearInterval(timer));
    return stream;
  },
});

bindIpc(router); // ipcMain.handle(RPC.INVOKE, …)

app.whenReady().then(() => {
  const win = new BrowserWindow({
    webPreferences: {
      preload: new URL('./preload.cjs', import.meta.url).pathname,
      contextIsolation: true,
    },
  });
  win.loadURL('http://localhost:5173');

  // 可选：打开 dev Inspector 面板（幂等，仅 dev）
  openInspectorPanel();
});
```

已有 `AsyncGenerator` 时可用拉模式：

```ts
router.registerService('counter', {
  async *countdown(from: number) {
    for (let value = from; value > 0; value--) {
      yield { type: 'tick', data: { value } } satisfies CounterEvent;
      await new Promise((r) => setTimeout(r, 500));
    }
    return; // → end { status: 'completed', result: undefined }
  },
});
```

### 3. Preload

```ts
import { exposeRpcTransport } from '@code-agent/rpc/preload';

exposeRpcTransport(); // 只暴露 window.transport
```

### 4. 渲染层

```ts
import { createRpcClient } from '@code-agent/rpc/renderer';
import type { Transport } from '@code-agent/rpc/protocol';
import type { MainServices } from './contracts';

const transport = (window as unknown as { transport: Transport }).transport;

const client = createRpcClient<MainServices>(transport, {
  counter: { countdown: true }, // 流式方法清单（与契约编译期校验）
});

await client.echo.hello('world');

const stream = client.counter.countdown(5);
stream.on('tick', ({ value }) => console.log(value));
stream.onEnd((end) => {
  if (end.status === 'completed') console.log('done');
  else if (end.status === 'failed') console.error(end.error.code, end.error.message);
  else console.log('aborted');
});

stream.abort(); // 取消是一种终局，不是异常
```

契约中返回 `RpcStream<E, R>` 的方法，会被 `RpcClient<Services>` 自动映射为
`RpcStreamHandle<E, R>`（多出 `abort()` 与 `signal`）。

## 错误模型

错误是信封数据，不依赖 IPC reject：

```ts
type RpcResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: RpcErrorInfo }; // { code, message, data? }
```

渲染层客户端在 `ok: false` 时抛出 `RpcError`（`RpcErrorInfo` 的 throwable 包装）。
机制保留码在 `RPC_ERROR`：`RPC_SERVICE_NOT_FOUND`、`RPC_METHOD_NOT_FOUND`、
`RPC_HANDLER_ERROR`。业务码为自由字符串，约定带服务前缀（如 `counter.LIMIT_REACHED`）。

## 流生命周期

```
调用 → open → 0..n 条 next 帧 → 恰好一个终局：completed | failed | aborted
```

- 渲染层 `stream.abort()` 与服务端 `stream.onAbort(cb)` 走同一条取消链路
- end / error / abort 的竞争由机制内部 first-wins 决出，业务不会重复发终局
- 拉模式（`createRpcStream(generator)`）自动泵送；生成器 throw 会以 `failed` 结束，
  不会让流悬挂

## Mock 传输

同一份客户端代码可直接跑在纯浏览器里（无 Electron、无 preload）：

```ts
import { createMockTransport } from '@code-agent/rpc/mock';
import { createRpcClient } from '@code-agent/rpc/renderer';

const transport = createMockTransport({
  invoke: (service, method, args) =>
    service === 'echo' && method === 'hello' ? `hello ${args[0]}` : undefined,
  stream: (service, method) =>
    service === 'counter' && method === 'countdown'
      ? {
          intervalMs: 100,
          events: [
            { type: 'tick', data: { value: 3 } },
            { type: 'tick', data: { value: 2 } },
          ],
          end: { status: 'completed', result: undefined },
        }
      : undefined,
});

const client = createRpcClient<MainServices>(transport, { counter: { countdown: true } });
```

契约约束：参数与返回值必须可结构化克隆（禁止函数、class 实例）。

## Inspector（仅 dev）

独立 `BrowserWindow` 面板把每次调用展示为时间线（方向、服务/方法、状态、耗时、载荷、
流帧）。事件来自协议层三处入口（preload invoke、单一 stream tap、main dispatch/emitter），
业务代码零改动。

- `registerInspectorSchemePrivileges()`：在 `app.whenReady()` 之前调用
- `openInspectorPanel()`：从菜单 / 快捷键 / 命令调用；幂等（已开则聚焦）
- 所有 Inspector 代码由 `process.env.NODE_ENV === 'production'` **字面量** 守卫，
  构建器可整段折叠。请在你的构建配置里保持该字面量
  （如 `define: { 'process.env.NODE_ENV': '"production"' }`）

限制：面板 preload 按「已安装包」定位（`<pkg>/dist/**/inspector/panel/preload.cjs`）。
若你把本包完全打进自己的 bundle（未 externalize），Inspector 面板将找不到 preload。

面板不会自动打开 DevTools，需要调试面板本身时手动唤起。

## 构建形态

| 条件 | 入口 |
| --- | --- |
| `import`（ESM） | `dist/**` |
| `require`（CJS） | `dist/cjs/**`（带 `"type": "commonjs"` 标记） |
| `types` | 单份 `dist/**/*.d.ts` |

## 兼容性

- Node.js `>= 18`
- Electron `>= 32`（`main` / `preload` 子路径；可选 peer）
- 渲染层代码零依赖，任意 Chromium 上下文可用

## 发布前检查清单

本包当前使用内部 scope 且标记 `private`。对外发布前：

1. 选定中性包名，更新 `package.json` 与两份 README
2. 移除 `"private": true`
3. `npm run build`（ESM + CJS），确认 `dist/cjs/package.json`
4. `npm pack --dry-run` —— 包内只应含 `dist`、README ×2、LICENSE、CHANGELOG
5. 确认生产构建已剥离 Inspector（在你自己的产物里 `grep rpc:__inspector`）

## 许可证

MIT
