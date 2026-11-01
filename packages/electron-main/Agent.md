# @code-agent/electron-main

> Electron 主进程 — 桌面应用的"身体"

## 职责

- 应用启动编排（静态路径、生命周期、服务装配、窗口创建）
- 注册 IPC 处理器（实现收口在 `@code-agent/rpc/main` 的 `bindIpc`）
- 提供 preload 入口（哑管道，实现收口在 `@code-agent/rpc/preload`）
- 提供本地能力服务（文件系统、目录对话框等）
- 管理对话会话（Agent 实例复用、工具确认门控、取消收口）
- 配置持久化存储
- 开发态接入 RPC Inspector 与 React DevTools

## 目录结构

```
src/
├── index.ts                  # 入口：创建 AppBootstrap 并 bootstrap()
├── AppBootstrap.ts           # 启动编排：路径 / 生命周期 / 服务装配 / 窗口 / 开发工具
├── window/
│   └── MainWindow.ts         # BrowserWindow 封装：创建参数 / 页面加载 / DevTools
├── logger/
│   ├── ConsoleLogger.ts      # 主进程控制台日志实现
│   └── index.ts
├── preload/
│   └── index.ts              # preload 构建入口：一行 exposeRpcTransport()
└── rpc/
    └── services/             # 服务实现（implements contracts 中的契约）
        ├── ConfigServiceImpl.ts  # 配置读写 / JSON 持久化 / 连接探活
        ├── ChatServiceImpl.ts    # ChatService ↔ ChatSession 适配（流/取消/忙锁错误码）
        ├── ChatSession.ts        # 会话保持 + 确认门控 + 终局清理（不依赖 Electron/RPC）
        ├── FileServiceImpl.ts    # 目录对话框 / 文件树 / 读文件
        ├── WorkspaceState.ts     # 当前项目路径（服务间共享）
        └── index.ts              # registerServices：Composition Root
```

## 启动流程（AppBootstrap）

```
bootstrap()
├─ setupPaths()                       # 设置 DIST / VITE_PUBLIC
├─ [dev] registerInspectorSchemePrivileges()   # 必须在 app.ready 之前
├─ registerLifecycle()                # window-all-closed（非 darwin 退出）/ activate 重建窗口
├─ await app.whenReady()
└─ start()
   ├─ new RpcRouter<MainServices>({ serviceKeys })   # 键白名单运行时保险
   ├─ await registerServices(router, userData, logger) # 预载配置 → 注册三个服务
   ├─ bindIpc(router)                                # ipcMain.handle ↔ Router
   ├─ [dev] 加载 React DevTools 扩展（建窗前）
   ├─ createWindow()                                 # new MainWindow
   └─ [dev] 注册 Inspector 快捷键 Cmd/Ctrl+Alt+I
```

开发分支全部走 `import.meta.env.MODE === 'development'` 编译期常量，生产构建整段消除。

## RPC 通信

渲染层 ↔ 主进程走**单通道 dispatch + 信封协议**（设计文档见 `openspec/systems/rpc-communication.md`）：

- `rpc:invoke`：渲染层 → 主进程，载荷 `{ service, method, args }`，返回 `{ ok, data | error }` 信封
  （dev 下信封附带**可选** `traceId`，由 preload 生成、main 原样回带，供 Inspector 关联）
- `rpc:stream`：主进程 → 渲染层，流式方法按 `streamId` 推送 `next` / `end` 帧（`end` 携带 `completed` / `failed` / `aborted` 终局）
- 取消统一走句柄 `abort()` → 内置保留方法 `__stream.cancel(streamId)`，服务不各自定义 abort
- 服务契约（`MainServices`）定义在 `@code-agent/contracts`，类型单源
- 协议与机制实现（`RpcRouter` / `bindIpc` / `createRpcStream`）全部来自 `@code-agent/rpc/main`，本包不再自建 Router
- 服务注册：`registerAll` 读取各实现类的 `serviceName` 字段，与 `MainServices` 键对齐；白名单不符启动即 throw

## 核心服务

### ConfigServiceImpl

- `userData/config.json` JSON 持久化，启动时 `load()` 预载到内存缓存
- `getCached()` 同步读缓存：`ChatService.send` 同步签名需要在构造 Agent 时立刻拿到配置
- 读取以 `DEFAULT_CONFIG` 为底做浅合并，缺字段自动补默认值
- `testConnection()` 用 `GET {baseUrl}/models` 探活（5s 超时）

### ChatServiceImpl / ChatSession

`ChatServiceImpl` 只做 RPC 适配（见 `openspec/changes/003-chat-session`）：

- `send()` 同步创建会话流，`createRpcStream(generator)` 包装事件流；`onAbort` → `session.abort()`
- 忙锁异常翻译为带业务码的失败终局（`chat.BUSY`），避免被 Router 包成通用 `RPC_HANDLER_ERROR`
- `confirmTool()` 把 UI 决议投递给会话

`ChatSession` 负责会话本体（不依赖 Electron / RPC，Agent 通过工厂注入，便于单测）：

- **会话保持**：按「配置快照 + 项目路径」复用 Agent，配置或项目变更时重建
- **确认门控**：`onConfirm` 挂起为待决表，`confirm(id, ok)` first-wins 决议；取消 / 异常 / 终局时统一按拒绝收口
- **忙锁**：同一时刻至多一条在途流，同步置位避免同 tick 重入
- **完整性判定**：中断造成「assistant 声明了 tool_call 但没有 tool 结果」时标记 dirty，下次对话重建会话
- 未打开项目时工作目录退化为 `process.cwd()`

### FileServiceImpl

- 系统目录选择对话框（选中后写入 `WorkspaceState`）
- 递归文件树：跳过隐藏文件与 `node_modules` / `.git` / `dist` / `build` / `.next` / `.cache`，最大深度 6
- 读文件（UTF-8）
- 目录在前、文件在后，各自按名称排序

## Inspector（开发态可观测性）

来源：`@code-agent/rpc/main`（方案见 `libs/rpc/openspec/changes/002-rpc-inspector/`）

- `registerInspectorSchemePrivileges()`：注册 `rpc-inspector://` 自定义 scheme（必须在 `app.whenReady()` 前）
- `openInspectorPanel()`：打开独立 Inspector 面板窗口
- 快捷键：`CommandOrControl+Alt+I`（仅 dev），`will-quit` 时注销
- 埋点与面板逻辑均在 rpc 包内，本包只负责触发与生命周期；生产构建零残留

## 开发约定

1. **IPC 只做薄适配**：bindIpc 不写业务逻辑，分发由 Router 承担，业务在 services 里
2. **Router 不依赖 Electron**：纯逻辑 + 注入 StreamEmitter，保证可单测（实现在 rpc 包）
3. **错误走信封**：handler 异常包装成 `{ ok: false }` 返回，不向 IPC 层抛异常
4. **主进程不阻塞**：耗时操作异步执行，避免阻塞事件循环
5. **会话与适配分离**：ChatSession 只管状态与门控，RPC 映射留在 ChatServiceImpl
6. **文档分层**：`openspec/changes/` 放单次需求文档；`openspec/systems/` 放核心子系统的方案设计文档（RPC 服务端、窗口与生命周期管理）——规范见根 Agent.md

## 文档索引

**changes/**：`001-rpc-communication` · `002-rpc-communication-v2` · `003-chat-session`

**systems/**：

- [IPC / RPC 通信子系统](./openspec/systems/rpc-communication.md)
- 窗口与生命周期管理 — 待记录

## 构建

使用 electron-vite 构建。开发时在根目录运行：

```bash
pnpm dev
```

单独构建：

```bash
pnpm build:electron
```

测试（Vitest，`test/` 按 `src/` 目录镜像组织）：

```bash
pnpm --filter @code-agent/electron-main test
```

## 依赖

- `@code-agent/contracts` — 共享类型与服务契约
- `@code-agent/rpc` — RPC 通信机制（protocol / main / preload / inspector）
- `@code-agent/agent-core` — Agent 引擎
