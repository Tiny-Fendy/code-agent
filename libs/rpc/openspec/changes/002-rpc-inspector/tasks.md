# RPC Inspector（可观测性）- 任务拆解 (tasks.md)

> 范围：Phase 2 — 在 `libs/rpc` 内落地 v3 方案：协议层 traceId 信封 + preload/main 双侧埋点
> + main 进程聚合 + 独立窗口零框架面板。
> 决策依据见 [design.md](./design.md) D1–D19，需求见 [spec.md](./spec.md) F1–F28（含增补 F8a / F17b）。

## 开发顺序

先协议（信封 + traceId），再纯逻辑（tracer 等），再双侧埋点，再面板窗口与 UI，最后生产剥离验证。

```
Task 1 协议信封 + traceId ──┬──→ Task 3 preload 埋点+上传 ──┐
                            └──→ Task 4 main 埋点+聚合 ─────┤──→ Task 5 面板窗口+接入 ──→ Task 6 面板 UI ──→ Task 7 剥离验证+文档 ──→ Task 8 事件模型收口+安全边界
Task 2 inspector 纯逻辑 ────┴───────────────────────────────┘
```

---

## Task 1: 协议信封 + traceId 回带（protocol / preload / bindIpc）

**优先级**：P0  **对应决策**：D2 / D12 / D14

**任务内容**：

- [x] `protocol.ts`：+ `RpcRequestEnvelope = RpcRequest & { traceId?: string }`、
  `RpcResponseEnvelope<T> = RpcResponse<T> & { traceId?: string }`（types only；
  `RpcRequest` / `RpcResponse` / Router 签名不动）
- [x] `preload/index.ts` 重构为 DI 工厂：`createRpcTransport(ipc: IpcRendererLike): Transport`
  + `exposeRpcTransport()` 薄壳（宿主接入不变）；`invoke` 内 `createTraceId()` 生成 traceId 写入信封
- [x] `main/bindIpc.ts`：抽取 `createDispatchHandler(router)` 纯函数（dispatch 外壳），
  返回时 `req.traceId` 存在则 `{ ...res, traceId: req.traceId }` 回带；`bindIpc` 薄壳签名不变
- [x] 单测：preload 工厂（假 ipc 断言请求信封含 UUID 形状 traceId）、dispatch handler（假 router 断言回带）
- [x] 新建 `src/inspector/core/trace-id.ts` 先行落地（Task 2 的纯逻辑模块之一，Task 1 依赖它）

**验收标准**：

- `pnpm --filter @code-agent/rpc test`、`typecheck` 全绿
- 既有 Router / MockTransport 测试零改动通过（traceId 可选字段，构造处无需补）
- Unary 与 Streaming 链路行为零回退

---

## Task 2: inspector 纯逻辑模块（electron-free）

**优先级**：P0  **对应决策**：D4 / D16（可与 Task 1 并行）

**任务内容**：

- [x] `src/inspector/core/types.ts`：`RpcTraceEvent` / `RpcTraceSide` / `RpcTracePhase`（含 `webContentsId?`）
- [x] `src/inspector/core/tracer.ts`：`RpcTracer`（环形 1000 / subscribe / getEvents / clear）
- [x] `src/inspector/core/truncate.ts`：二进制占位 / ≤2048 经 JSON 往返保留结构 / 超长截断 / 循环引用退化 `String().slice(0,256)`
- [x] `src/inspector/core/trace-id.ts`：`createTraceId()`（`globalThis.crypto.randomUUID()`）
- [x] `src/inspector/core/stream-map.ts`：`streamId → {traceId,service,method}`（FIFO 500，end 清理）
- [x] `src/inspector/core/channels.ts`：`INSPECTOR_UPLOAD` / `INSPECTOR_EVENT` / `INSPECTOR_CONTROL`
  （**不进 protocol.ts 的 RPC 对象**，理由见 D16）
- [x] `src/inspector/index.ts` 汇总导出纯逻辑；`package.json` + `./inspector` export + `"sideEffects": false`
- [x] 单测：环形溢出丢弃最旧 / subscribe 增量 / clear / truncate 全分支 / stream-map 回填清理淘汰 /
  createTraceId 形状

**验收标准**：

- 全部模块不 import electron（含类型层）
- `pnpm --filter @code-agent/rpc test` 全绿

---

## Task 3: preload 埋点 + 上传（renderer 侧）

**优先级**：P0  **对应决策**：D3.1 / D3.3

**任务内容**：

- [x] `src/inspector/capture/renderer.ts`：`createPreloadInspector(ipc)` 返回
  `{ onInvokeStart, onInvokeEnd }`；内部 truncate + `ipc.send(INSPECTOR_UPLOAD, event)`
- [x] **模块级单一 stream tap**：`ipc.on(RPC.STREAM, tap)`，同一 ipc 实例幂等（模块级 WeakSet）；
  按 stream-map 回填 traceId/service/method，`stream-end` 时清理
- [x] `createRpcTransport` 接入：dev 字面量守卫内创建 inspector，`invoke` 出入口可选链调用；
  invoke 响应含 `__stream` 时写 stream-map
- [x] 单测（假 ipc 桩）：
  - invoke 产生 request + response 两条 upload 事件，duration / ok / error 形状正确
  - 流式：响应含 `__stream` 后，tap 收到的帧事件带正确 traceId；end 帧后映射被清理
  - 多个 `onStream` 订阅共存时，每帧只 record 一次（tap 与 onStream 无关）
  - 重复 `createPreloadInspector(ipc)` 不重复注册 tap

**验收标准**：

- preload 仍无业务方法名，`exposeRpcTransport()` 签名不变
- `pnpm --filter @code-agent/rpc typecheck`、`test` 全绿

---

## Task 4: main 埋点 + 聚合

**优先级**：P0  **对应决策**：D3.2 / D3.3 / D4

**任务内容**：

- [x] `src/inspector/capture/main-tracer.ts`：`getMainTracer()` 单例
- [x] `src/inspector/capture/main.ts`：`initMainInspector()`（模块级幂等）：
  `ipcMain.on(INSPECTOR_UPLOAD)` 接收上报 → 标 `webContentsId: event.sender.id` → `tracer.record`；
  返回 `{ tracer, record, wrapEmitter }`
- [x] `createDispatchHandler(router, inspector?)`：出入口 record（response 带
  `process.hrtime.bigint()` 差值 duration、`webContentsId`、`__stream` 时带 streamId）；
  traceEmitter 包装流帧 record 后再 `sender.send`（`isDestroyed` 守卫保留）
- [x] `bindIpc` 接入：dev 字面量守卫内 `initMainInspector()`，签名不变
- [x] 单测：注入假 router / inspector / 时钟，断言事件形状、duration 数值、traceId 回带、
  流帧经 wrapEmitter 先 record 后 send

**验收标准**：

- Router 零改动（diff 为空）
- `pnpm --filter @code-agent/rpc test` 全绿

---

## Task 5: 面板窗口 + 自定义协议 + panel preload + electron-main 接入

**优先级**：P1  **对应决策**：D5.1 / D5.4 / D13 / D15

**任务内容**：

- [x] `src/inspector/panel/page/html.ts`：`PANEL_HTML` 骨架（占位页面，Task 6 填充完整 UI）
- [x] `src/inspector/panel/preload.cts`：contextBridge 暴露 `__rpcInspector`
  `{ onEvent(cb), subscribe(), clear() }`；两个通道字符串内联字面量 + 注释指向 core/channels.ts（D16）
- [x] `tsconfig.json` include + `"src/**/*.cts"`
- [x] `src/inspector/panel/index.ts`（装配；协议 / 窗口 / 订阅分别在 `protocol.ts` / `window.ts` / `publisher.ts`）：
  - `registerInspectorSchemePrivileges()`（pre-ready，`standard + secure`）
  - `openInspectorPanel()`（幂等：protocol.handle 一次性注册，仅 `panel` 路径其余 404；
    窗口存在则 focus；`webContents.destroyed` 清订阅）
  - 面板 preload 定位：`createRequire(import.meta.url).resolve('@code-agent/rpc/main')` 上溯包根
    拼 `dist/inspector/panel/preload.cjs`（D5.4；`exports` 各子路径需带 `default` 条件，否则 CJS 解析抛
    `ERR_PACKAGE_PATH_NOT_EXPORTED`）
  - control 处理：`subscribe` → 回快照 + 登记订阅；`clear` → tracer.clear() + 广播 `cleared`
  - tracer.subscribe → 向订阅 webContents 集合推送 `{type:'event', event}`（isDestroyed 守卫）
  - 两函数内置 dev 字面量守卫
- [x] `src/main/index.ts` 导出 `registerInspectorSchemePrivileges` / `openInspectorPanel` / `getMainTracer`
- [x] electron-main dev 接入：boot 在 `app.whenReady()` 前调 `registerInspectorSchemePrivileges()`；
  菜单 / 命令触发 `openInspectorPanel()`

**验收标准**：

- dev 下实际打开独立面板窗口，`rpc-inspector://panel` 加载成功，控制台无协议 / CSP 报错
- 面板 subscribe 后收到快照与增量事件；clear 后双侧清空
- `pnpm typecheck` 全绿

---

## Task 6: 面板 UI（html.ts 完整实现）

**优先级**：P1  **对应决策**：D5.2 / D5.3 / F16–F20

**任务内容**：

- [x] 主表一行 = 一次完整调用：调用（最左）/ 时间 / 发送方 ⇄ 接收方 / 调用级状态 / 耗时，点击整行展开
- [x] 详情为嵌套表格：请求 / 响应（流式追加各帧），两侧重复事件去重（优先 renderer 侧）
- [x] payload 单独一行、手风琴式默认收起，点击展开：对象按 2 空格缩进 JSON，简单类型原文
- [x] 响应事件携带 `payload`（返回值 / error），供详情展示响应数据
- [x] 过滤栏：service / method / 状态 / 最小耗时 / 来源窗口（webContentsId，从已见事件收集选项）
- [x] 清除按钮（control clear）、暂停/恢复（本地停渲，恢复时重新 subscribe 拉快照，D5.3）
- [x] `__stream.cancel` 行显式标注「取消调用」+ 目标 streamId（F20）
- [x] 增量渲染：`Map<traceId, RowGroup>` 局部更新，不全量重绘
- [x] 分组 / 过滤逻辑抽纯函数并补单测（D17）

**验收标准**：

- 单文件、零外部资源引用
- Unary 四事件（R→M→M→R）完整可见，M response duration 正确
- 高频流（100 帧/秒）下不卡顿

---

## Task 7: 生产剥离验证 + 文档回写

**优先级**：P1  **对应决策**：D6

**任务内容**：

- [x] electron-main 生产构建，输出目录 grep 零残留：
  `RpcTraceEvent` / `rpc:__inspector` / `rpc-inspector` / `openInspectorPanel` /
  `registerInspectorSchemePrivileges`（验收对象=消费方产物，非 rpc 自身 dist，D6）
- [x] `package.json` 确认无 React / Vue 依赖、`sideEffects: false` 已声明
- [x] 全仓回归：`pnpm typecheck`、`pnpm test`（rpc / electron-main / web / agent-core / contracts）全绿
- [x] 回写 `openspec/systems/rpc.md`：新增「Inspector（可观测性）」小节（架构 / 通道 / 接入方式 /
  生产剥离约定），更新 §13 路线图状态
- [x] 本 change 三件套状态更新为"已实现"，tasks 勾选收尾

**验收标准**：

- 消费方生产产物 grep 零残留
- 全包测试 + typecheck 通过
- systems/rpc.md 与代码实现一致

---

## Task 8: 事件模型收口与安全边界（面板迭代期重构）

**优先级**：P1  **对应决策**：D18 / D19

**任务内容**：

- [x] `src/inspector/core/events.ts`：事件模型唯一写入点——`TraceOrigin` + `requestEvent` / `responseEvent` /
  `frameEvent` + `streamIdOf`；phase→字段映射、截断、错误子集、终局三态推导只此一份
- [x] preload / main 两侧退化为「来源 + 去向」适配器：`createPreloadInspector` 只上报、
  `createTraceEmitter` 只保留「先 record 再 send」的顺序语义
- [x] `core/types.ts`：`RpcTraceEvent` 改为按 `phase` 的判别联合（`RpcRequestEvent` / `RpcResponseEvent` /
  `RpcStreamNextEvent` / `RpcStreamEndEvent` + `RpcTraceBase`），分支类型随 `@code-agent/rpc/inspector` 导出
- [x] main 侧 response 以 `withPayload: false` 构造（面板以 renderer 副本为准，F16）
- [x] `src/inspector/core/sanitize.ts` + `initMainInspector` 接入：上报事件跨信任边界后逐字段重建（F8a）
- [x] 面板渲染安全：`esc` 转义 + `rpcStatusClass` 白名单 + 窗口选项转义（F17b）
- [x] 单测：`sanitize` 全分支、`frameEvent` / `responseEvent` 形状、两侧埋点断言按新契约更新
- [x] 文档：F9 换判别联合定义、D18 补判别联合与 `side` / `phase` 不用 `enum` 的理由、D19 记录双层防御

**验收标准**：

- rpc `typecheck` / `test` / `build` 全绿，面板行为零回退（两侧事件形状不变）
- 事件字段或终局语义变化时，改动点收敛在 `core/events.ts` / `core/types.ts` / `core/sanitize.ts` 三处，
  不再需要逐侧修改

---

## 依赖关系

```
Task 1 (协议信封+traceId) ──→ Task 3 (preload 埋点+上传) ──┐
                              Task 4 (main 埋点+聚合) ─────┤──→ Task 5 (面板窗口+接入) ──→ Task 6 (面板 UI) ──→ Task 7 (验证+文档)
Task 2 (纯逻辑模块) ──────────┴────────────────────────────┘
Task 8（事件模型收口+安全边界）：依赖 Task 3 / 4 的事件产生路径与 Task 6 的面板渲染实现
```

- Task 1、Task 2 可并行（Task 1 仅需 trace-id.ts，可由 Task 2 先行落地）
- Task 3 / 4 依赖 Task 1（信封）+ Task 2（tracer / truncate / channels / stream-map）
- Task 5 依赖 Task 4 的聚合源就绪
- Task 6 依赖 Task 5 的窗口与推送通道
- Task 7 最后

## 不在本次做

- mock / 纯浏览器模式的 inspector 接入（D11）
- 面板持久化日志、导出
- 远程调试、多机器聚合
- DevTools 扩展、页内浮层（v1/v2 已否决，见 design 方案演进记录）
- 开源发布的文档材料（README / 英文文档等）——已由
  [005-release-readiness](../005-release-readiness/spec.md) 完成
