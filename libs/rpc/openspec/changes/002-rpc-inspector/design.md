# RPC Inspector（可观测性）- 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) F1–F28。
> 状态：**已实现（Phase 2，v3 定稿）**。

## 方案演进记录

- **v1（页内浮层）**：renderer 进程聚合事件 + iframe 浮层注入业务页面。否决——注入业务页面 DOM
  有样式/逻辑相互干扰风险；事件数据须回送页面上下文；CSP 严格的页面直接拒绝。
- **v2（DevTools 扩展）**：调研后否决——Electron 仅支持 Chrome 扩展 API 子集
  （`session.loadExtension` 加载未打包扩展，MV3 支持不全）；面板要拿 main 进程数据仍需自建通道；
  扩展的分发与加载对消费方是额外负担。
- **v3（本文）**：preload 隔离世界埋点 → 事件上报 main 统一聚合 → 独立 BrowserWindow 面板。
  业务页面零注入，数据处理不进页面，窗口管理用原生能力。

## D1. 归属与边界

**Inspector 归属 `libs/rpc` 包**。理由：

- 协议是 IPC 的单源事实，调试必须与协议同包演进，否则协议一改面板就脱节
- 埋点只能在协议入口（preload / main dispatch / emitter）做，这些都在 rpc 包内
- 消费方零配置：import 即用，不必在 electron-main / web 各自实现埋点

**包内新增 `src/inspector/` 目录**，模块按「纯逻辑 / 采集 / 展示」三层划分：

| 模块 | 内容 | import electron |
| --- | --- | --- |
| `core/types.ts` | `RpcTraceEvent` 等类型 | 否 |
| `core/events.ts` | 事件构造器（唯一写入点 + `TraceOrigin`，D18） | 否 |
| `core/sanitize.ts` | 上报事件校验与重建（D19） | 否 |
| `core/tracer.ts` | `RpcTracer` 环形缓冲 | 否 |
| `core/truncate.ts` | payload 截断 | 否 |
| `core/trace-id.ts` | `createTraceId()` | 否 |
| `core/stream-map.ts` | streamId → {traceId,service,method} 映射 | 否 |
| `core/channels.ts` | 三个 inspector 通道常量（D16） | 否 |
| `capture/renderer.ts` | preload 侧埋点（DI 接收 ipc 句柄） | 否（类型层面也不依赖） |
| `capture/main-tracer.ts` | main 进程 tracer 单例 | 否 |
| `capture/main.ts` | upload 通道监听 + 事件聚合 | 是 |
| `capture/emitter.ts` | 流帧先 record 再投递（D3.2） | 否 |
| `panel/index.ts` | 面板装配（协议 + 订阅 + 窗口） | 是 |
| `panel/protocol.ts` | 自定义协议 / privileges / preload 定位 | 是 |
| `panel/window.ts` | 面板窗口创建与聚焦 | 是 |
| `panel/publisher.ts` | 订阅表 + 快照 + 广播 + control 通道 | 是 |
| `panel/page/html.ts` | 面板页面外壳（内存字符串） | 否 |
| `panel/page/view-model.ts` | 面板视图纯逻辑（内联 JS 源，D17） | 否 |
| `panel/page/style.ts` | 面板样式常量 | 否 |
| `panel/page/render.ts` | 展示值 → HTML 片段（纯字符串） | 否 |
| `panel/page/app.ts` | 面板控制器（状态 + DOM 接线） | 否 |
| `panel/preload.cts` | 面板窗口的 CJS preload 桥 | 是 |

> 目录结构（`core` / `capture` / `panel` 三层）的重组方案见
> [004-inspector-module-layout](../004-inspector-module-layout/design.md)（已实现，本节路径已迁移）。

**导出面**：

- `@code-agent/rpc/protocol`：+ `RpcRequestEnvelope` / `RpcResponseEnvelope`（types only）
- `@code-agent/rpc/inspector`（新子路径）：`RpcTracer` / `truncate` / `createTraceId` / 事件类型——
  electron-free 纯逻辑，供自定义面板或测试消费
- `@code-agent/rpc/main`：+ `registerInspectorSchemePrivileges()` / `openInspectorPanel()` / `getMainTracer()`

`package.json`：+ `./inspector` export、+ `"sideEffects": false`；`tsconfig.json` include 增加 `src/**/*.cts`。

## D2. traceId 传播链（信封层）

```
renderer client  ──transport.invoke(s,m,args)──►  preload（隔离世界）
                                                    │ createTraceId()
                                                    │ record R request → upload
                                                    ▼
                                     RpcRequestEnvelope {service,method,args,traceId}
                                                    │ ipcRenderer.invoke(rpc:invoke)
                                                    ▼
                                              main bindIpc
                                                    │ record M request
                                                    ▼
                                              Router.dispatch（零改动）
                                                    │ handler 执行
                                                    ▼
                                     RpcResponseEnvelope {ok,data|error,traceId}  ← bindIpc 回带
                                                    │ record M response（duration）
                                                    ▼
                                              preload 收到响应
                                                    │ record R response → upload
                                                    │ 若 data.__stream：写 streamId→traceId 映射
                                                    ▼
                                              renderer client 拆信封
                                                （RpcResponse 视图，traceId 被结构化类型吞掉，无感知）
```

流式场景：invoke 响应为 `{ ok: true, data: { __stream: streamId }, traceId }`。

- **preload 侧**：维护 `streamId → {traceId, service, method}` 映射表，stream tap 收到帧时回填
- **main 侧**：`traceEmitter` 闭包直接持有 `req.traceId`，无需映射表

**为什么 traceId 不进帧**：帧已有 `streamId`，重复携带 traceId 是冗余；
映射关系在 invoke 响应里一次性建立即可，协议帧零改动。

**为什么是可选字段的信封类型，而不是直接改 `RpcRequest` / `RpcResponse`**：

- `RpcResponse` 联合类型是全包错误语义的单源，加一个正交的可观测字段会污染每个消费点
- 可选字段保证 mock Transport、既有测试、未来纯 Node 客户端零改动（构造处不必补 traceId）
- Router 签名零改动——dispatch 返回 `RpcResponse`，traceId 由 bindIpc 外壳在信封层附加

## D3. 埋点位置（仅协议入口）

### D3.1 preload 侧（renderer 进程的隔离世界）

`preload/index.ts` 重构为 **DI 工厂 + 薄壳**（宿主接入方式不变，工厂可注入假 ipc 单测）：

```typescript
// IpcRendererLike：invoke / on / removeListener / send 的结构子集，DI 使埋点可单测
export function createRpcTransport(ipc: IpcRendererLike): Transport {
  const inspector = process.env.NODE_ENV !== 'production' ? createPreloadInspector(ipc) : null;
  return {
    invoke(service, method, args) {
      const traceId = createTraceId();
      inspector?.onInvokeStart({ traceId, service, method, args });
      return ipc.invoke(RPC.INVOKE, { service, method, args, traceId }).then((res) => {
        inspector?.onInvokeEnd(traceId, service, method, res);
        return res;   // 信封原样返回：类型兼容 RpcResponse，client 无感知
      });
    },
    onStream(cb) { /* 现有实现不变 */ },
  };
}

export function exposeRpcTransport(): void {
  contextBridge.exposeInMainWorld('transport', createRpcTransport(ipcRenderer));
}
```

`createPreloadInspector(ipc)`（`capture/renderer.ts`）：

- `onInvokeStart` / `onInvokeEnd`：构造事件 → truncate → `ipc.send(INSPECTOR_UPLOAD, event)`
- **模块级单一 stream tap**：`ipc.on(RPC.STREAM, tapListener)`，与 `transport.onStream` 的订阅完全无关。
  幂等保证：同一 ipc 实例只注册一次（模块级 WeakSet 记录）
- tap 内按 `streamId` 查映射表回填 `traceId / service / method`；`stream-end` 时清理映射
- 映射表容量 500，FIFO 淘汰（正常 end 会清理，溢出仅兜底异常流）

**为什么 tap 必须独立**：`transport.onStream` 被每个 `RpcStreamImpl` 句柄各调用一次
（每句柄一对 `ipcRenderer.on` / `removeListener`），若埋点挂在 onStream 回调里，
N 个并发流句柄会让每帧产生 N 条重复事件。

### D3.2 main 侧（main 进程）

`bindIpc.ts` 外壳（dispatch 逻辑抽为可单测的纯函数，`bindIpc` 只负责挂 `ipcMain.handle`）：

```typescript
export function bindIpc(router: DispatchSurface): void {
  const inspector = process.env.NODE_ENV !== 'production' ? initMainInspector() : null;
  ipcMain.handle(RPC.INVOKE, createDispatchHandler(router, inspector));
}
```

`createDispatchHandler(router, inspector?)` 返回的 handler：

```typescript
async (event, req: RpcRequestEnvelope) => {
  const sender = event.sender;
  inspector?.record({ traceId: req.traceId, side: 'main', phase: 'request',
    service: req.service, method: req.method, payload: truncate(req.args),
    webContentsId: sender.id, timestamp: Date.now() });

  const emitter = inspector ? inspector.wrapEmitter(sender, req) : defaultEmitter(sender);
  const t0 = process.hrtime.bigint();
  const res = await router.dispatch(req.service, req.method, req.args, emitter);

  inspector?.record({ traceId: req.traceId, side: 'main', phase: 'response',
    service: req.service, method: req.method, ok: res.ok, error: res.ok ? undefined : res.error,
    duration: Number(process.hrtime.bigint() - t0) / 1e6,
    webContentsId: sender.id, timestamp: Date.now(),
    ...(res.ok && isStreamRef(res.data) ? { streamId: res.data.__stream } : {}) });
  return req.traceId ? { ...res, traceId: req.traceId } : res;   // 回带 traceId
};
```

`wrapEmitter` 包装 `sender.send`：每个流帧先 record（main 侧时间戳 / endStatus）再原样发送，
`isDestroyed()` 守卫保留在最外层。

### D3.3 上传与聚合（renderer→main，单向）

**聚合唯一在 main，无 main→renderer 方向转发**——这是 v3 与 v1 的核心差异。

```
preload（隔离世界）                    main
   │ record → truncate                   ▲
     └─ ipc.send('rpc:__inspector:upload', event) ─┘
                                       capture/main：
                                       ipcMain.on(UPLOAD, (e, ev) =>
                                         tracer.record({ ...ev, webContentsId: e.sender.id }))
```

- 上传用 `ipcRenderer.send`（非 invoke）：fire-and-forget，不给调用链路加任何 await 开销
- `initMainInspector()` 由 `bindIpc` 的 dev 守卫分支调用（模块级幂等），
  注册 upload 监听并返回 `{ tracer, record, wrapEmitter }`
- preload 不持有 tracer、不做聚合——事件在其产生的进程只活一次（构造→截断→发出）

## D4. 纯逻辑模块（electron-free）

**`RpcTracer`**（`core/tracer.ts`）：环形缓冲 + 订阅。

```typescript
export class RpcTracer {
  private buffer: RpcTraceEvent[] = [];
  private subscribers = new Set<(e: RpcTraceEvent) => void>();
  constructor(private readonly capacity = 1000) {}

  record(event: RpcTraceEvent): void {
    if (this.buffer.length >= this.capacity) this.buffer.shift();
    this.buffer.push(event);
    for (const cb of this.subscribers) cb(event);
  }
  subscribe(cb: (e: RpcTraceEvent) => void): () => void {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }
  getEvents(): readonly RpcTraceEvent[] { return this.buffer; }
  clear(): void { this.buffer.length = 0; }
}
```

- main 进程单例由 `capture/main-tracer.ts` 的 `getMainTracer()` 提供
- renderer 侧**没有** tracer（v3 删除 renderer 聚合）

**`truncate(value)`**（`core/truncate.ts`）：
- `ArrayBuffer` / `TypedArray` / `Buffer` → `[TypedArray len=N]`（不 stringify）
- 否则 `JSON.stringify(value)`：序列化长度 ≤2048 时经 `JSON.parse` 往返再返回——
  保留结构让面板能按对象格式化（还保证是纯数据、可结构化克隆）；超长 → 前 2048 + `…[truncated]`
- stringify 抛错（循环引用等）→ `String(value).slice(0, 256)`

**`createTraceId()`**（`core/trace-id.ts`）：`globalThis.crypto.randomUUID()`。
Web Crypto 在 Node 20+ / 浏览器 / preload 隔离世界均全局可用，无需 import `node:crypto`，
同一份代码三处通用。

**`core/stream-map.ts`**：`streamId → {traceId, service, method}`，写入于 invoke 响应（含 `__stream`），
清理于 `stream-end`，容量 500 FIFO 兜底。仅 preload 侧使用。

## D5. 面板（独立 BrowserWindow）

### D5.1 加载链路

```
main: registerInspectorSchemePrivileges()     ← app ready 前（消费方 boot；函数内置 dev 守卫）
main: openInspectorPanel()                    ← ready 后任意时机（菜单 / 快捷键 / 命令）
        │ 幂等注册 protocol.handle('rpc-inspector', …)（一次性）
        │ 已打开则 focus 返回
        ▼ 创建 BrowserWindow
          webPreferences: { preload: <包根>/dist/inspector/panel/preload.cjs,
                            contextIsolation: true, sandbox: true }
        │ 面板是 dev 专属工具：创建后默认 openDevTools({ mode: 'detach' })（独立窗口，不挤压面板）
        ▼ loadURL('rpc-inspector://panel')
protocol.handle → new Response(PANEL_HTML, { content-type: text/html })   ← 内存字符串，非 fs
        ▼
panel preload.cjs：contextBridge 暴露 __rpcInspector { onEvent, subscribe, clear }
        ▼
面板页面：onEvent(cb) 注册渲染 → subscribe()
        ▼ 'rpc:__inspector:control' {type:'subscribe'}
main：回 {type:'snapshot', events: tracer.getEvents()} → 登记该 webContents 为订阅者
main：tracer.subscribe(event => 向订阅者集合 send('rpc:__inspector:event', {type:'event', event}))
控制 'clear'：tracer.clear() → 向全部订阅者广播 {type:'cleared'}
```

### D5.2 视图结构

主表一行 = 一次完整调用（请求 + 响应 + 流帧都收进详情），类比 DevTools Network 的请求列表：
默认只看到一行，展开后才是这次往返的请求参数与响应数据。

```
┌──────────────────────┬──────────┬────────────────────┬──────────┬────────────┐
│ 调用                 │ 时间     │ 发送方 → 接收方    │ 状态     │ 耗时       │
├──────────────────────┼──────────┼────────────────────┼──────────┼────────────┤
│ chat.send            │ 10:01:02 │ Renderer ⇄ Main    │ ok       │ 14.2 ms    │ ▸
│ chat.stream 帧 3     │ 10:01:09 │ Renderer ⇄ Main    │ completed│ 300 ms     │ ▾
│   └─ 嵌套表格：时间 │ 阶段 │ 发送方 → 接收方 │ 状态 │ 耗时
│       10:01:09 │ 请求 │ Renderer → Main  │       │          │
│       ▸ payload   ← 请求参数，默认收起，点击展开完整 JSON
│       10:01:09 │ 响应 │ Main → Renderer  │ ok    │ 3 ms     │
│       ▸ payload   ← 响应数据
│       10:01:09 │ 帧   │ Main → Renderer  │ stream│          │
│       ▸ payload
│       10:01:09 │ 帧   │ Main → Renderer  │ stream│          │
│       ▸ payload
│       10:01:09 │ 帧   │ Main → Renderer  │ completed│       │
│       ▸ payload
│ ⛔ __stream.cancel   │ 10:01:12 │ Renderer ⇄ Main    │ ok       │ 1 ms       │ ▸
└──────────────────────┴──────────┴────────────────────┴──────────┴────────────┘
```

- 调用列在最左：`service.method`；流式调用附「流式帧 N」标记；`__stream.cancel` 标注「取消调用」（F20）
- 主行流向固定为 `Renderer ⇄ Main`（一次往返），详情里再按 `phase` 细分：
  `request` 是 `Renderer → Main`，响应与帧都是 `Main → Renderer`；名称写全
- 去重：同一次往返两侧各记一份 request / response / 帧，详情只展示一份（优先 renderer 侧，缺失退回 main 侧），
  避免一次往返摊成四行事件
- 调用级状态：流终局 > 有帧未终局 > 响应 ok / error > 进行中；耗时：流取总耗时，Unary 取响应侧 `duration`
- payload 单开一行：手风琴式，默认收起只显示切换标签，点击展开完整内容
  （纯对象按 2 空格缩进 JSON、简单类型原文、`max-height` 内滚动）
- 耗时列内容左对齐

### D5.3 渲染策略

- 增量渲染：`Map<traceId, RowGroup>` 维护分组，新事件局部更新对应行，不全量重绘；
  展开态（调用详情展开 / payload 展开）记在独立 `Set` 里，重绘后按 key 恢复
- **暂停 = 面板本地停止渲染；恢复 = 重新 `subscribe` 拉快照重建**。
  无本地缓冲队列——main tracer 的环形缓冲就是事实源，恢复时快照即最新全貌；
  因此 main 对同一面板的重复 subscribe 必须重发快照（订阅只登记一次，退订仍只发生在窗口销毁时）
- 面板页面独占窗口，无宿主样式冲突，不再需要 shadow DOM（v1 页内浮层的隔离手段随之废弃）

### D5.4 面板 preload 的形态与定位

面板 preload 必须是物理文件（`webPreferences.preload` 只收路径），两条约束：

1. **CJS 产物**：Electron 的 ESM preload 要求 `.mjs` 且 `sandbox: false`；
   用 `.cts` 源文件经 tsc（module NodeNext）产出 `dist/inspector/panel/preload.cjs`，
   sandboxed preload 可直接加载，面板窗口保持 `sandbox: true`
2. **运行时定位**：electron-vite 未用 `externalizeDepsPlugin`，rpc 会被打进消费方 bundle，
   bundle 内 `import.meta.url` 指向宿主产物、无法回推 rpc 的 dist。
   故用 `createRequire(import.meta.url).resolve('@code-agent/rpc/main')` 解析出
   `<pkg>/dist/main/index.js`，上溯包根再拼 `dist/inspector/panel/preload.cjs`。
   dev（pnpm workspace 符号链接，resolve 默认返回真实路径）与发布后（node_modules 实体）均成立。
   前提是 `exports` 每个子路径都带 `default` 条件：`createRequire` 走 require/node/default
   条件集，仅声明 `import` 会直接抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`

`.cts` 不能 import 包内 ESM 模块（CJS require ESM 会抛错），
故两个通道字符串在 preload.cts 内联字面量，注释指向 `core/channels.ts` 单源（D16）。

### D5.5 为什么独立窗口（决策记录）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 页内浮层 / iframe（v1） | 否决 | 注入业务 DOM；样式/逻辑相互干扰；事件须回送页面上下文；严格 CSP 直接拒绝 |
| DevTools 扩展（v2） | 否决 | Electron 扩展支持仅为子集（loadExtension + MV3 不全）；main 数据仍需自建通道；分发负担转移给消费方 |
| **独立 BrowserWindow（v3）** | **采用** | 独立渲染进程完全隔离；聚合/缓冲在 main，面板纯视图；窗口管理原生；protocol 内存服务零资产管道 |

数据处理（聚合 / 环形缓冲 / 截断兜底）全部在 main，面板只负责渲染与过滤——
即使面板卡顿也不影响业务窗口与埋点链路。

## D6. 生产剥离

全部 inspector 代码包裹**字面量**守卫：

```typescript
if (process.env.NODE_ENV !== 'production') {
  // 埋点 / 上传 / 聚合 / 面板
}
```

**不抽共享常量**（如不写 `const IS_DEV = ...` 再到处引用）：
bundler 的 define 把 `process.env.NODE_ENV` 替换为字面量后，`'production' !== 'production'`
恒为 false 才能被可靠折叠；跨模块的常量传播依赖不确定的内联优化，不在验收口径上冒险。

机制：

- **renderer / preload / main（Vite / electron-vite）**：默认已 define `process.env.NODE_ENV`，
  守卫折叠后 inspector 模块的 import 变为死引用
- **`sideEffects: false`**（package.json）：向 bundler 声明 rpc 模块无副作用，
  死引用模块（tracer / channels / 面板 HTML / panel/index 等）整体 tree-shake 消除
- **纯 Node 消费者**（如 tsx 跑测试）：`process.env.NODE_ENV` 是运行时变量，守卫为运行时判断，
  不消除——但纯 Node 场景无 UI，开销仅为几处空判断

**验收口径（Task 7）**：grep 的对象是**消费方产物**——`packages/electron-main` 的
electron-vite 生产构建输出目录，符号清单：`RpcTraceEvent` / `rpc:__inspector` / `rpc-inspector` /
`openInspectorPanel` / `registerInspectorSchemePrivileges`。
rpc 自身 dist 是 tsc 产物（tsc 不消除死代码，且 panel preload.cjs 本就存在于其中），不作为验收对象。

**协议层的 traceId 信封字段本身不剥离**（F26）：生产也保留，一个 UUID 字符串开销可忽略，
且对生产日志定位有价值。剥离的是记录、上传、聚合、面板逻辑。

## D7. 不引入 UI 框架

面板用 vanilla JS 实现。理由：

- RPC 包定位是机制层，不应把 UI 框架选择强加给消费方
- 面板功能简单（表格 + 过滤 + 折叠），原生 DOM 完全胜任
- 消费方若要自绘面板（如集成进应用设置页）：
  main 侧 `getMainTracer().subscribe()` 或 `@code-agent/rpc/inspector` 的纯逻辑模块即事件源

`@code-agent/rpc/package.json` 的 dependencies / peerDependencies 不出现 react / vue 等框架包。

## D8. 时间戳（双时钟）

- `timestamp: number` 用 `Date.now()`（Unix ms）——跨进程同源，可全局排序，面板按此排序
- `duration?: number` 用本地高精度时钟差值：preload 用 `performance.now()` 差值，
  main 用 `process.hrtime.bigint()` 差值转 ms（`Number(ns) / 1e6`）——只用于该侧耗时展示，不跨侧比较

同一调用的四个事件（R request → M request → M response → R response）按 `timestamp`
全局有序，误差 ms 级，足够定位"卡在哪一侧"；每侧 `duration` 是该侧实测高精度耗时。

## D9. 不修改流式帧协议

`StreamFrame` 形状不变（`{streamId, kind, value}`）。traceId 经 invoke 响应的
`{__stream, traceId}` 一次性映射到 streamId，帧本身不加字段。保证：

- 协议演进不破坏现有帧处理逻辑（RpcStreamImpl 零改动）
- mock Transport 无需改帧结构
- 未来 client-stream / bidi 沿用同一映射思路

## D10. 与现有系统的关系

- **Router 纯逻辑核心不变**：埋点在 bindIpc 外壳，不进 Router 内部；dispatch 签名不变
- **preload 哑管道原则保留**：三个 `rpc:__inspector:*` 是机制保留通道（与 `rpc:stream` 同级），
  不暴露业务方法；宿主 preload 入口仍是一行 `exposeRpcTransport()`
- **渲染端零改动**：`Transport` 签名、`RpcResponse` 语义、`createRpcClient` / `RpcStreamImpl` 均不变
  （信封多出的可选 traceId 被结构化类型自然吞掉）
- **消费方接入仅两处**（electron-main，均内置 dev 守卫，无需消费方自己包判断）：
  1. boot 在 `app.whenReady()` 之前调 `registerInspectorSchemePrivileges()`
  2. 需要打开面板处（菜单 / 快捷键 / 命令）调 `openInspectorPanel()`
- **web / preload 宿主 / 契约层：零改动**

## D11. mock / 纯浏览器模式不支持

`@code-agent/rpc/mock` 面向纯浏览器 UI 调试（无 preload / 无 main）。
v3 的聚合模型是"main 单例聚合"，mock 场景无 main 进程，模型不成立；
若本地再设 tracer，聚合语义两态化（本地 or main），复杂度大于收益。

- mock Transport 不接 tracer、不生成 traceId（可选字段，类型兼容）
- 浏览器调试诉求由 mock 脚本作者自行 `console`
- 若未来确有诉求，可在 `@code-agent/rpc/inspector` 纯逻辑模块上自建本地聚合，
  不进本包默认链路

## D12. traceId 影响面

| 位置 | 改动 |
| --- | --- |
| `protocol.ts` | + `RpcRequestEnvelope` / `RpcResponseEnvelope`（types only） |
| `preload/index.ts` | 重构为 `createRpcTransport(ipc)` 工厂 + `exposeRpcTransport()` 薄壳；invoke 生成 traceId 写入信封 |
| `main/bindIpc.ts` | 抽取 `createDispatchHandler`（traceId 回带 + 埋点钩子）；`bindIpc` 薄壳不变签名 |
| `main/Router.ts` | **零改动** |
| `renderer/client.ts` / `stream.ts` | **零改动** |
| `mock/index.ts` | **零改动**（可选字段，不生成） |
| 既有测试 | 构造 `RpcRequest` 处无需补字段（可选）；新增信封回带断言 |

`Transport.invoke` 签名不变（`(service, method, args)`），traceId 的生成与附加封装在
transport 实现内部；返回类型仍是 `Promise<RpcResponse<unknown>>`，
`RpcResponseEnvelope` 作为更具体的类型可赋值兼容，client 无感知。

## D13. 自定义协议权限注册

`rpc-inspector://` 是自定义 scheme，需注册为 privileged 才能作为窗口加载源：

```typescript
// main，app.whenReady() 之前（registerInspectorSchemePrivileges 内）
protocol.registerSchemesAsPrivileged([
  { scheme: 'rpc-inspector', privileges: { standard: true, secure: true, supportFetchAPI: false } },
]);

// app ready 后（openInspectorPanel 内，幂等）
protocol.handle('rpc-inspector', (req) => {
  const url = new URL(req.url);
  if (url.hostname === 'panel') {
    return new Response(PANEL_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  return new Response('not found', { status: 404 });
});
```

- `standard: true`：标准 URL 语义（同源策略等）；`secure: true`：安全上下文
- 不开启 `bypassCSP`：dev 工具也守安全边界
- 只服务 `panel` 一个路径，其他 404
- **HTML 内联为 TS 字符串模块（`panel/page/html.ts` 导出 `PANEL_HTML`）**：tsc 不拷贝 .html 资产
  （rootDir 外资产不进 dist），bundle 后 fs 路径亦失真；内存字符串经 protocol.handle
  直接服务，零资产管道、零 fs 拷贝
- 面板 preload 必须物理文件，定位策略见 D5.4

## D14. traceId 生成源

`traceId` 由**发起 invoke 的一侧**生成：

- Electron 场景：preload 的 `transport.invoke` 生成（`globalThis.crypto.randomUUID()`，
  preload 隔离世界可访问 Web Crypto）
- main 进程不生成 traceId，只回带——main 对 traceId 无状态
- mock 不生成（D11）
- `__stream.cancel` 是一次普通 invoke，故取消调用自带独立 traceId；
  与被取消流的关联靠 `args[0]`（streamId），面板据此标注（F20）

## D15. 事件流与面板生命周期

- `openInspectorPanel()` 幂等：窗口已存在则 focus，不重复创建
- 面板关闭：`webContents` 的 `destroyed` 事件触发订阅移除（推送前另有 `isDestroyed()` 守卫）
- 多面板同开：订阅者集合广播，天然支持
- `clear` 广播：任一面板 clear → main tracer.clear() → 全部订阅面板收到 `cleared`
- 无面板打开时：tracer 照常 record（环形缓冲有界，开销为每事件一次对象构造 +
  preload 侧一次 ipc send，dev 下可忽略）；面板后开时经快照看到历史事件
- 暂停仅面板本地（D5.3），不产生控制通道往返

## D16. inspector 通道常量的归属

三个通道常量集中在 `src/inspector/core/channels.ts`，**不进 `protocol.ts` 的 `RPC` 对象**：

```typescript
export const INSPECTOR_UPLOAD = 'rpc:__inspector:upload';   // preload → main 事件上报
export const INSPECTOR_EVENT = 'rpc:__inspector:event';     // main → 面板 事件推送
export const INSPECTOR_CONTROL = 'rpc:__inspector:control'; // 面板 → main subscribe/clear
```

原因：`protocol.ts` 的 `RPC` 对象被全链路静态 import，其中字符串必进生产 bundle，
违背 F27 的 grep 零残留验收；`core/channels.ts` 仅被 dev 守卫分支引用，随 tree-shake 消除。

例外：`panel/preload.cts` 因 CJS↔ESM 隔离无法 import `core/channels.ts`（D5.4），
内联 `INSPECTOR_EVENT` / `INSPECTOR_CONTROL` 两个字面量，注释指回单源。

## D17. 测试策略

- 沿用包内 **node:test（`tsx --test`）**，与既有 Router / MockTransport 测试一致，不引入新框架
- 纯逻辑单测全覆盖：`RpcTracer`（容量溢出 / 订阅 / 清空）、`truncate`（超长 / 循环引用 / 二进制）、
  `createTraceId`（UUID 形状）、stream-map（回填 / 清理 / FIFO 淘汰）
- preload 埋点：`createRpcTransport` / `createPreloadInspector` 注入假 ipc
  （invoke / on / send 桩），断言事件形状、upload 通道、tap 幂等、多 onStream 订阅不重复 record
- main 埋点：`createDispatchHandler` 注入假 router / inspector / 时钟，
  断言事件形状、duration、traceId 回带；`initMainInspector` 的 ipcMain 注册属薄壳，手工验证
- 面板：分组 / 过滤等可抽纯函数的部分单测；DOM 渲染手工验证

## D18. 事件构造器单一写入点（`core/events.ts`）

**问题**：`core/types.ts` 只有类型，没有唯一构造实现。preload 与 main 各自拼装 `RpcTraceEvent`，
同一套推导规则存在两份：帧的 `next / end` 分支、`endStatus → ok / error`、payload 截断时机、
`{ __stream }` 提取。新增字段或终局语义变化必须同步两处，是漂移风险。

**方案**：`inspector/core/events.ts` 作为事件模型的唯一写入点。

- `TraceOrigin`：`{ traceId, side, service, method, webContentsId? }`——两侧唯一的差异是「来源」
- `requestEvent` / `responseEvent` / `frameEvent`：phase → 字段映射、截断、错误子集、终局三态推导只此一份
- `streamIdOf(res)`：替代两侧各自实现的 `extractStreamId`
- 两侧退化为适配器：preload 提供来源 + `ipc.send` 去向；main 提供来源 + `tracer.record` 去向，
  `createTraceEmitter` 只保留「先 record 再 send」的顺序语义

**保留的不对称（不是重复）**：main 侧 response 传 `withPayload: false`——面板以 renderer 副本为准
（F16），main 侧只作「已响应」的事实，避免同一份响应数据在环形缓冲里存两次。

**帧事件仍两侧各记一份**：main 记录「已发出」，renderer 记录「已收到」，两者在窗口销毁 / 帧丢弃时
才出现差异，是真实信号；展示层按 F16 去重（优先 renderer）。这与上面的「构造重复」是两件事：
前者是同一事实被实现两次，后者是不同事实被分别记录。

**判别联合（`phase` 为判别式）**：`RpcTraceEvent` 由四支构成——`RpcRequestEvent` / `RpcResponseEvent` /
`RpcStreamNextEvent` / `RpcStreamEndEvent`，每支只含该阶段真实拥有的字段：

- 非法组合在编译期消失（`request` 不会带 `endStatus`，`response` 必带 `ok`）
- `core/events.ts` 各构造器返回类型与支一一对应，消费侧 `switch (ev.phase)` 可穷尽
- 代价：测试构造事件需补齐该支必填字段；面板内联 JS 无类型，运行时行为不变

**`side` / `phase` 用字符串字面量，不用 `enum`**（这是会到处使用的类型，故明确记录）：

- 事件要跨进程结构化克隆，值本身即语义，日志 / DevTools / IPC 抓包可直接读
- 面板是自包含内联脚本（F15），无法 import → `enum` 会迫使面板再写一份字面量，约束力归零
- `enum` 引入运行时对象，与 `"sideEffects": false` 的摇树目标冲突；`const enum` 又受
  `isolatedModules` / 跨包 `.d.ts` 限制
- 需要运行时遍历取值（如白名单校验）时用 `as const` 数组 + 守卫函数，不引入 `enum`

## D19. 面板渲染与上报的安全边界

**问题**：面板以字符串拼接 + `innerHTML` 渲染（零框架，D7）。事件字段来自 IPC 上报，
跨信任边界后运行期没有类型约束，而 `endStatus` 等值会被拼进 `class` 属性——
`'x" onmouseover="alert(1)'` 可跳出属性，形成 DOM XSS。面板 CSP 为
`script-src 'unsafe-inline'`（内联脚本必需），不构成兜底。

**方案：渲染侧 + 入口侧双层防御。**

- 渲染侧：所有进入 HTML 的业务数据经 `esc`（转义 `& < > "`）；状态类名不可直接使用原始值，
  统一走 `rpcStatusClass` 白名单（`ok / error / completed / failed / aborted / stream / pending`），
  未知值回落 `pending`；窗口下拉选项的 id 同样转义。
- 可验证性：HTML 构建（`rpcRenderCallRow` / `rpcRenderDetailRow` / `rpcRenderPayloadRow` 等）
  抽为 `panel/page/render.ts` 的纯字符串函数，DOM 读写留在 `app.ts`，渲染输出可在 Node 下直接断言。
- 入口侧：`initMainInspector` 的 `INSPECTOR_UPLOAD` 监听在写入聚合器前调用
  `sanitizeTraceEvent` 逐字段重建：必填字段（traceId / side / service / method / timestamp）非法
  整条丢弃，可选字段（duration / error / streamId / payload）非法仅忽略，未声明字段一律不透传；
  `webContentsId` 由 main 强制覆盖为 `sender.id`。
- 残余影响面：面板窗口 `sandbox: true` + `contextIsolation: true`，页面仅有
  `__rpcInspector { onEvent, subscribe, clear }`，无 Node 能力；即便注入成功也无法越出面板。
