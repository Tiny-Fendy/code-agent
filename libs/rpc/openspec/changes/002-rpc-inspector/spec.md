# RPC Inspector（可观测性）- 需求规格 (spec.md)

> 所属系统：[RPC 通信机制包](../../systems/rpc.md)
> 状态：**已实现（Phase 2，v3 方案）**。方案见 [design.md](./design.md)，任务拆解见 [tasks.md](./tasks.md)。
> v3 定稿：埋点在 preload 隔离世界 + 事件聚合唯一在 main 进程 + 面板为独立 BrowserWindow。

## 1. 背景

第一期 IPC 调试靠临时 `console.log` 与 Chromium DevTools Network 面板。
后者只能看到 `rpc:invoke` 这一条通道、载荷是打包后的 `{service,method,args}`，
无法回答这些关键问题：

- 一次 `chat.send` 从 renderer 发出到 main 收到，IPC 开销多少？handler 耗时多少？回传又花多少？
- 一条流推了多少帧？哪一帧卡了？终局是 completed / failed / aborted？
- abort 后到底是 renderer 没发 cancel、main 没收到、还是收到了但 onAbort 钩子没执行？

这些问题的答案都在**协议层**——preload、main dispatch、StreamEmitter 三处出入口。
把埋点放在协议层，所有服务自动获得可观测，业务零侵入。

本包定位是未来可开源发布的通用 IPC 通信方案（非本工程特供），
inspector 作为协议内置的可观测能力随包提供，消费方零 UI 代码。

## 2. 目标

让 `@code-agent/rpc` 成为"通信 + 协议 + 调试"的完整方案：

1. 任一 Unary / Streaming 调用，在 dev 模式下都能被结构化记录（双侧时间戳、耗时、状态、截断后的载荷）
2. request ↔ response ↔ stream 帧可通过 `traceId` / `streamId` 关联成一次完整调用
3. 事件聚合唯一在 main 进程；面板为独立窗口的零框架 HTML 页面，业务页面零注入、零改动
4. 生产构建零运行时开销、零代码残留

## 3. 详细需求

### 3.1 关联 ID（traceId，信封层可选字段）

- F1：protocol 新增信封类型 `RpcRequestEnvelope = RpcRequest & { traceId?: string }`，
  traceId 由 preload 的 `transport.invoke` 在发出时生成（`globalThis.crypto.randomUUID()`）。
  **`RpcRequest` 核心类型与 `Router.dispatch` 签名不变**
- F2：protocol 新增 `RpcResponseEnvelope<T> = RpcResponse<T> & { traceId?: string }`，
  由 main 的 `bindIpc` 在 dispatch 返回后原样回带 `req.traceId`。
  **`RpcResponse` 联合类型不变**，渲染端 client 拆信封逻辑无感知
- F3：流式帧不增加 traceId；invoke 响应同时携带 `traceId` 与 `{ __stream: streamId }`，
  埋点侧据此建立 `traceId ↔ streamId` 映射
- F4：traceId 生成与回带对业务完全透明；字段可选，mock Transport 与既有构造 `RpcRequest` 的代码无需修改

### 3.2 埋点（仅协议入口）

- F5：preload 隔离世界埋点：`transport.invoke` 出入口记录 `request` / `response` 事件；
  模块级**单一 tap** 监听 `RPC.STREAM` 记录全部流帧——独立于 `transport.onStream` 的按订阅者监听
  （onStream 每个流句柄各注册一次 `ipcRenderer.on`，若埋点挂在 onStream 回调会按句柄数重复记录）
- F6：main 侧在 `bindIpc` dispatch 出入口记录 `request` / `response` 事件（response 携带 handler 高精度耗时）；
  以 `traceEmitter` 包装 `sender.send`，记录每个流帧的 `stream-next` / `stream-end` 事件
- F7：埋点只存在于协议层三处（preload invoke / preload stream tap、main dispatch / emitter），
  Router 内部与业务代码零改动；业务页面零注入
- F8：preload 产生的事件就地截断后，经单向通道 `rpc:__inspector:upload`（`ipcRenderer.send`，fire-and-forget）
  上报 main；main 接收时以 `event.sender.id` 标注来源窗口
- F8a：上报数据按**不可信输入**处理：main 在写入聚合器前按事件模型逐字段重建——
  必填字段（traceId / side / service / method / timestamp）非法则整条丢弃，可选字段非法则忽略，
  未声明字段一律不透传；`webContentsId` 由 main 强制覆盖为 `sender.id`

### 3.3 事件模型

- F9：统一事件结构 `RpcTraceEvent`（按 `phase` 判别联合，每支只含该阶段真实字段）：
  ```typescript
  interface RpcTraceBase {
    traceId: string;
    side: 'renderer' | 'main';
    service: string;
    method: string;
    webContentsId?: number;   // main 聚合时标注的来源窗口
    timestamp: number;        // Date.now()，跨侧可全局排序
  }
  type RpcTraceEvent =
    | (RpcTraceBase & { phase: 'request'; payload: unknown })   // args，截断后保留结构
    | (RpcTraceBase & { phase: 'response'; ok: boolean;
                        payload?: unknown;                      // data（失败为 error）；main 侧不存
                        duration?: number;                      // 该侧高精度处理耗时（ms）
                        error?: { code: string; message: string };
                        streamId?: string })                    // 流式调用的流句柄
    | (RpcTraceBase & { phase: 'stream-next'; streamId: string; payload: unknown })
    | (RpcTraceBase & { phase: 'stream-end'; streamId: string;
                        endStatus: 'completed' | 'failed' | 'aborted';
                        ok: boolean; error?: { code: string; message: string } });
  ```
  判别式用字符串字面量而非 `enum`（跨进程序列化 + 面板内联 JS 无运行时导入，见 design D18）
- F10：payload 截断策略统一，且在**事件产生侧**就地执行（preload 截断后再 upload，控制 IPC 载荷）：
  二进制（ArrayBuffer / TypedArray / Buffer）显示 `[TypedArray len=N]`；
  其余 `JSON.stringify` 后 ≤2048 字符经 JSON 往返保留结构（面板按对象格式化，且仍可结构化克隆），
  超长截断为前 2048 + `…[truncated]`；stringify 失败（循环引用）退化为 `String(value).slice(0, 256)`

### 3.4 事件聚合与存储

- F11：`RpcTracer` 持有固定容量环形缓冲区（默认 1000 条），超出丢弃最旧
- F12：提供 `subscribe(cb)` 订阅新事件、`getEvents()` 取快照、`clear()` 清空
- F13：**聚合唯一在 main 进程**：main 持有单一 `RpcTracer` 单例，聚合本进程 dispatch / emitter 事件
  与各窗口 preload 上报事件；preload 与渲染层页面均不存储事件
- F14：面板及自定义消费者经 main tracer 的 subscribe 获得事件流（推送链路见 3.6）

### 3.5 面板（独立窗口）

- F15：面板为独立 `BrowserWindow`，页面内容来自**内存 HTML 字符串**（inline CSS + vanilla JS），
  经自定义协议 `rpc-inspector://panel` 由 `protocol.handle` 服务；零外部资源、零 UI 框架
- F16：面板主表一行 = 一次完整调用（类比 DevTools Network 的请求列表）：
  调用名（最左）/ 时间 / `Renderer ⇄ Main` / 调用级状态 / 耗时 / 展开箭头；点击整行展开详情
- F17：详情为嵌套表格，依次列出「请求 / 响应」（流式调用再追加各帧），
  列为：时间 / 阶段 / 发送方 → 接收方 / 状态 / 耗时；
  同一事件两侧都记录时只展示一份（优先 renderer 侧），避免一次往返出现四行
- F17a：payload 单独占一行、手风琴式默认收起（只显示切换标签，点击展开；请求 / 响应 / 帧同理）；
  纯对象按 2 空格缩进 JSON 渲染，简单类型原文，展开态限高滚动
- F17b：渲染安全：所有进入 HTML 的业务字段必须转义；状态类名走白名单（未知值回落 `pending`），
  不直接拼接上报值；面板 `sandbox` + `contextIsolation` + CSP 作纵深防御
- F18：支持按 service / method / 状态 / 最小耗时 / 来源窗口（webContentsId）过滤
- F19：支持清除（经控制通道清空 main tracer）、暂停捕获（面板本地行为）
- F20：`__stream.cancel` 自身是一次普通 invoke、天然携带 trace；面板对 service 为 `__stream` 的行
  显式标注「取消调用」，并显示 `args[0]`（目标 streamId）以关联被取消的流，
  支撑 abort 链路排障（cancel 是否发出、main 是否收到）

### 3.6 加载与通信

- F21：`@code-agent/rpc/main` 导出 `registerInspectorSchemePrivileges()`（必须在 `app.whenReady()` 之前调用）
  与 `openInspectorPanel()`（ready 后调用；幂等：重复调用聚焦既有窗口；
  内部一次性完成 `protocol.handle` 注册，从内存字符串服务 HTML，仅 `panel` 一个路径，其余 404）
- F22：面板窗口 `webPreferences`：`contextIsolation: true` + `sandbox: true`，自带 CJS 小 preload
  （`.cts` 源文件编译为 `dist/inspector/panel/preload.cjs`，运行时经包根定位）；
  preload 经 contextBridge 暴露最小控制面，面板页面无任何 Node 能力
- F23：事件推送 main→panel：`webContents.send('rpc:__inspector:event', …)`；
  面板打开后经 `rpc:__inspector:control` 发 `subscribe`，main 先回事件快照再推增量；
  控制消息 `clear` 清空 main tracer 并向所有已订阅面板广播
- F24：业务页面零改动零注入——被观测不需要页面任何配合，面板窗口与业务窗口完全隔离

### 3.7 生产剥离

- F25：全部埋点 / 上报 / 面板代码以字面量 `process.env.NODE_ENV !== 'production'` 守卫
  （不抽共享常量，保证构建期 define 替换后可被折叠为死代码）
- F26：`package.json` 声明 `sideEffects: false`；inspector 运行时代码（通道常量 / tracer / 面板 HTML /
  panel preload）仅被守卫分支引用，生产 tree-shake 消除。
  **traceId 信封字段属协议层，生产保留**（一个 UUID 字符串，开销可忽略，且对生产日志定位有价值）
- F27：验收口径以**消费方产物**为准：`packages/electron-main` 生产构建输出 grep 无
  `RpcTraceEvent` / `rpc:__inspector` / `rpc-inspector` / `openInspectorPanel` 等符号
  （rpc 自身 dist 是 tsc 产物，tsc 不做死代码消除，不作为验收对象）
- F28：`@code-agent/rpc` 不引入 React / Vue 等 UI 框架依赖

## 4. 非目标

- mock / 纯浏览器模式不支持 inspector（无 main 进程可聚合，mock Transport 不接入 tracer）
- 不做持久化日志（内存环足矣，调试期数据无需落盘）
- 不做性能 profiling / 火焰图（仅时延拆解）
- 不做远程调试 / 导出（本地 dev 工具）
- 不修改流式帧协议（traceId 不进帧）
- 不注入业务页面（无页内浮层、不做 DevTools 扩展）

## 5. 验收方向

- dev 模式下发送一条 Unary 调用，面板可见 R request / M request / M response / R response 四条事件，
  且 M response 事件的 `duration` 等于 handler 实际耗时
- dev 模式下发起一条流式调用，面板可见 invoke 行下缩进展示所有 next 帧与 end 帧，end 帧带正确的 `endStatus`；
  调用中 abort，可见 `__stream.cancel` 标注行与 `end{aborted}` 帧的先后关系
- 多窗口同时调用时事件带 `webContentsId`，面板可按窗口过滤
- electron-main 生产构建产物 grep 无 inspector 相关符号（F27）
- `@code-agent/rpc/package.json` 无 React / Vue 依赖
- 全包 `pnpm typecheck`、`pnpm test` 通过，既有协议行为零回退
