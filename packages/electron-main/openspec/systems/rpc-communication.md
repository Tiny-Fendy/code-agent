# IPC / RPC 通信子系统（应用组装视图）

> 渲染层（web）↔ 主进程（electron-main）的统一通信方案在本应用中的组装与使用。
> 通信机制本身（协议 / Router / 流状态机 / 客户端）已抽离为独立包 `@code-agent/rpc`，
> 机制设计文档见 [libs/rpc/openspec/systems/rpc.md](../../../../libs/rpc/openspec/systems/rpc.md)；
> 本文档只维护应用侧视图：服务清单、装配方式、业务语义接入。

状态：已落地（Unary + Server Streaming v2）。
Phase 1 已完成：机制抽离为独立包 `@code-agent/rpc`，契约包 `shared` → `contracts` 更名同批执行。

---

## 1. 定位与原则

应用侧在机制之上补充两条原则：

| 原则 | 含义 |
| --- | --- |
| 契约单源 | 服务接口只在 `contracts` 定义一次，客户端与服务端靠编译期约束对齐 |
| 安全面最小 | `contextIsolation: true` + `nodeIntegration: false`，渲染层只触达 transport |

机制层原则（哑管道 / 信封化错误 / 机制化生命周期 / 纯逻辑核心）见 rpc 包文档。

---

## 2. 分层结构

```
┌──────────────────────────────────────────────────────────────┐
│ @code-agent/rpc（机制包，零业务概念）                            │
│   protocol.ts  RPC 通道 / 信封 / 流帧 / RpcStream 句柄 / 错误   │
│   main/        RpcRouter + createRpcStream + bindIpc          │
│   preload/     exposeRpcTransport()（哑管道实现）               │
│   renderer/    createRpcClient 双层 Proxy + RpcStreamImpl     │
│   mock/        通用 mock Transport 框架（脚本化业务场景注入）    │
├──────────────────────────────────────────────────────────────┤
│ @code-agent/contracts（业务契约包，纯类型 + 常量）               │
│   rpc/contract.ts  ConfigService / ChatService / FileService  │
│   types/           AgentEvent / SendResult / AppConfig 等 DTO │
└──────────────┬───────────────────────────────┬────────────────┘
               │ 编译期类型约束                  │ 编译期类型约束
┌──────────────▼──────────────┐   ┌────────────▼─────────────────┐
│ electron-main/src/           │   │ web/src/bridge/               │
│   rpc/services/  服务实现     │   │   index.ts  客户端装配入口     │
│   preload/index.ts 传输入口   │   │   mock.ts   业务场景声明      │
│   index.ts       组装与启动   │   │                               │
└──────────────┬──────────────┘   └────────────┬─────────────────┘
               │ ipcMain                        │ window.transport
┌──────────────▼────────────────────────────────▼─────────────────┐
│ electron-main/src/preload/index.ts  一行 exposeRpcTransport()   │
└──────────────────────────────────────────────────────────────────┘
```

关键文件（相对仓库根目录）：

- 机制包：`libs/rpc/src/protocol.ts`、`src/main/`（Router / bindIpc / createRpcStream）、
  `src/preload/`、`src/renderer/`（client / stream）、`src/mock/`
- 服务契约：`packages/contracts/src/rpc/contract.ts`
- 服务端业务实现：`packages/electron-main/src/rpc/services/`
- 传输层：`packages/electron-main/src/preload/index.ts`（仅调用 `exposeRpcTransport()`，构建入口由 electron.vite.config.ts 指向）
- 客户端入口：`packages/web/src/bridge/`（`index.ts` 装配 / `mock.ts` 业务场景）

---

## 3. 服务清单与交互模式

| 服务（契约键） | 模式 | 说明 |
| --- | --- | --- |
| `config.get/set/status` | Unary | 应用配置读写与 apiKey 存储状态（§5.4 的设置页提示依据） |
| `file.*` | Unary | 目录树等文件能力 |
| `chat.send` | Server Streaming | Agent 事件流（机制第一个深接入使用方，见 §5） |
| `chat.confirmTool` / `chat.answerUserInput` | Unary | 工具确认与 ask_user 回答回传 |
| `chat.listSessions` / `chat.getTranscript` / `chat.createSession` | Unary | 历史列表、只读流水与新建会话（§5.4） |
| `chat.getVerificationSetup` / `chat.confirmVerification` | Unary | 验证路径探测与首次确认（只读探测 + 宿主写 `.agent/`，§5.7） |
| `chat.getRunDiff` | Unary | 读取一轮变更差异（只读；快照为变更前、工作区为变更后，§5.8） |
| `chat.rollbackRun` | Unary | 回滚一轮变更（写操作；单文件或全部，§5.8） |
| `chat.getRunTrace` | Unary | 读取单次 Run 的运行轨迹（只读；第七期，§5.6） |

机制支持的全部模式（含未落地的 client-stream / bidi 演进路径）见 rpc 包文档。
远期：terminal 服务接入时复用同一套流标识、终局与取消原语。

---

## 4. 服务注册与启动

主进程 `app.whenReady()`：

1. `new RpcRouter<MainServices>({ serviceKeys: SERVICE_KEYS })`（契约键白名单）
2. `registerServices(router, app.getPath('userData'))`：构造 `ConfigServiceImpl`（先 `load()` 预载配置缓存）/ `ChatServiceImpl` / `FileServiceImpl`，共享 `WorkspaceState`（当前项目路径）；
   `router.registerAll([...])` 数组注册——各实现类的 `serviceName` 字段即注册名，
   由契约接口 `ServiceDef<'config'>` 等显式声明并编译期对齐 `MainServices` 键（机制见 rpc 包文档 §11），
   缺字段或不在白名单即启动 throw；新增服务只写实现类并塞进数组
3. `bindIpc(router)`：注册 `ipcMain.handle`

依赖装配采用 Composition Root：整个主进程只有启动组装函数一个地方允许 `new` 服务，
所有类的依赖只出现在构造函数参数里，不引入 IoC 容器。

---

## 5. 业务失败的表达：Agent 深接入

`chat.send` 使用机制 7.6 节的"结果类型表达业务终局"位置：

- 终局结果 `ChatSendResult = SendResult & RunEvidence & { runId }` 自身穷尽业务结局：
  `SendResult = completed | llmFailed | maxSteps | aborted`，`RunEvidence` 携带本轮 `verification`（命令 + 退出码）、
  `filesChanged` 与 `changeSet`，供 UI 标注「已验证 / 验证未通过 / 未验证」并提供变更入口；Agent.run 四个退出点各 return 对应结果，
  LLM 上游失败这类业务失败随 end{completed} 的 result 送达
- `runId` 是宿主侧本轮 id（`RunRecord.runId`）：`chat.getRunDiff / rollbackRun / getRunTrace` 都按它索引，
  渲染层不得用自造的轮次 id 替代（前端 `beginRun` 的 id 只用于事件路由）
- AgentEvent 事件流不再含 error / done 结束事件（结束语义只有一处）
- 消费端收口只有一处：`onEnd` 先按协议三态分支，completed 内再按 `ChatSendResult` 分业务终局

### 5.1 会话保持

- `ChatServiceImpl` 持有 `SessionHost`，内部是 agent-core 的 `Session`（1:1 持有 Agent），上下文跨 `send()` 连续累积
- `scope`（workspace + configSnapshot + 可选 projectMemory）创建时固定：配置或项目路径变更不重建，只对下一个会话生效；`projectMemory` 由宿主读取 `AGENTS.md`，恢复时随 `meta.scope` 带回
- 忙锁与终局完整性由内核保证，失败是 Turn 级、Session 不进入 failed
- 内核设计见 [session.md](../../../agent-core/openspec/systems/session.md)，历史方案见 [changes/003-chat-session](../changes/003-chat-session/design.md)

### 5.2 工具确认门控

- 高危工具执行前 yield `tool_call_confirm`，宿主 `onConfirm` 登记待决并挂起
- 渲染层 `chat.confirmTool(toolCallId, ok)` 决议，first-wins
- **早到决议缓冲**：用户可能在 `tool_call_confirm` 帧到达前就点下确认（渲染侧乐观交互）。`SessionHost` 对已知 `toolCallId` 但尚未登记的决议先暂存，待内核登记待决表时立即消费；条目带 30s TTL，到期删除并 warn，防止无主条目泄漏。未知且过期的 id 仍按未知处理（静默忽略），不阻塞当前轮
- 取消链路先置中断（让挂起中的确认按「中断」而非「拒绝」收口），再 settle 待决确认，最后中断引擎，避免生成器永久挂在 `await onConfirm`

### 5.3 忙锁与未初始化

- 上一轮流未终局时再次 `send`：返回立即失败的流，业务码 `chat.BUSY`
  （直接 throw 会被 Router 包成 `RPC_HANDLER_ERROR`，丢失业务码）
- 会话尚未初始化时 `send`：业务码 `chat.NOT_INITIALIZED`（`SessionNotInitializedError`），不退化为 `RPC_HANDLER_ERROR`。这是**防御码**：桌面 UI 正常流程不可达（主进程 `await init()` 完成后才注册路由，`init()` 失败则不注册），覆盖进程内宿主、自动化客户端与未来启动顺序变化。v2 抽 `AskUserBroker` + `SessionHost.create()` 消除"已构造未初始化"中间态后，该码与 `requireSession` 一并删除（见 006 D12）

### 5.4 历史会话

- `listSessions` 返回全部会话摘要（按 `updatedAt` 倒序），并随结果携带启动恢复失败信息
  `recoveryFailure`；不新增独立 RPC，避免 getter 悬空。
- `getTranscript` 打开历史会话的只读流水，**不切换主进程活动会话**；只有 `createSession`
  会 abort 当前轮并切换活动会话，渲染侧随之复位主对话区。
- 历史流水只包含 `user` / `assistant` 文本，工具调用、工具结果与空消息不进入该视图。
  这是 v1 的有意取舍：历史视图用于回看对话，不是运行轨迹审阅；完整 Run 数据仍在
  `sessions/<id>/runs/<runId>.json`，工具轨迹审阅属于第七期 diff/审阅面板。
  若未来要在历史中展示工具调用，需扩展 `TranscriptMessage` 的判别联合并同步渲染侧，
  按变更机制另立记录，不能在当前文本视图里临时拼接。
- 流水消息 id 与落盘稳定 id 对齐（`<runId>:m<序号>`，序号从 1 起），便于后续评测按 id 断言。

### 5.5 取消与中断的链路语义

RPC 的取消语义是**立即收口**，内核的收口语义是**必须记账**，两者通过"关闭流 + 后台排空"衔接：

1. 渲染层 `stream.abort()` → Router 立即以 `end { status: 'aborted' }` 关闭该流，取消之后的帧不再投递；
2. `ChatServiceImpl` 的桥接生成器在 `finally` 中把关闭信号传回 `SessionHost`；
3. `SessionHost` 先置中断、再收口待决确认（按中断，不按拒绝），然后把内核生成器**排空到自然终局**（过程事件丢弃）；
4. 内核按中断三分类固化 partial、回填未执行的 tool 消息、标记执行中被中断的工具，Session 落盘并回到 `idle`。

因此三种中断在链路层的表现是：

| 分类 | 事件流（RPC） | 终局 / 落盘 |
|------|---------------|-------------|
| 流式文本中 | 取消后不再有帧；已收到的 `text_delta` 保留 | assistant 消息含 partial + 「（输出被用户中断）」，`interrupted: true` |
| 已声明未执行 | 取消后不再有帧；`tool_call_confirm` 停在挂起态即被收口 | tool 消息「任务已中断，工具未执行」 |
| 工具执行中 | 取消后不再有帧 | tool 消息「工具执行被中断（可能已产生副作用）」，UI 以警告样式提示 |

- UI 侧 `stop()` 本地立即复位为 `aborted`，不等待后台收口；下一条消息或历史回放会看到落盘后的完整结果。
- 这是有意的取舍：取消必须即时，不能让用户等长任务结束；代价是中断收口结果不经由该条流回传。
- 若未来要求"取消后仍推送收口帧再结束"，需改 Router 的取消时序（延迟 `end`），属于协议级变更，须另行记录。

### 5.6 运行轨迹读取（第七期）

- `chat.getRunTrace(sessionId, runId)` 只读，来源于 `runs/<runId>.trace.jsonl`；不修改任何状态。
- 正常 Run 返回完整轨迹与 `end`；未终局的 Run 返回已有轨迹与 `status: 'crashed'`，供 UI 展示现场。
- 轨迹只含结构元数据，不含 `text_delta`、工具参数与完整结果；缺失 trace 的旧 Run 返回空数组与 `status: 'missing'`。
- 单次最多返回最近 200 条并标记 `truncated`；轨迹按会话保留 50 个 Run。
- 崩溃只做观测，不触发恢复；恢复仍走 §5.1 的既有语义。

### 5.7 验证路径探测与首次确认

- `chat.getVerificationSetup` 只读：已配置返回 `.agent/verification.json` 的落盘内容（`status: 'configured'`），
  否则按「人工覆盖 > 记忆 > CI 实测命令 > 标记文件」返回建议（`suggested` / `none`）。
  探测只决定**建议命令**，不执行命令、不写文件。
- `chat.confirmVerification(command, source?)` 是 `.agent/` 的唯一写入口：宿主以原子写落盘，
  目录 / 文件权限 0700 / 0600；模型的 `write_file` / `edit_file` 被 PathGuard 拒绝（`path_agent_denied`）。
- 记忆层只识别 `AGENTS.md` 的约定行（`验证命令：pnpm test` 形态），不做结构化解析；
  CI 层只认 `run:` 步骤中的测试类命令；标记文件层按 lockfile / 构建清单给出该生态默认测试入口。
- 渲染侧仅在打开项目后探测，确认条「暂不」只做本次运行内的抑制，不落盘。

### 5.8 变更差异读取（第七期）

- `chat.getRunDiff(sessionId, runId)` 只读：以落盘 `Run.changeSet` 为索引，快照目录内容为「变更前」、
  工作区当前内容为「变更后」；无变更集时返回空 `files`。
- 文件状态为 `added / modified / deleted`；二进制标 `binary`，超 1MB 或超 1200 行标 `truncated`。
- 不修改任何文件；回滚是独立写操作（7.5）。

### 5.9 变更回滚（第七期）

- `chat.rollbackRun(sessionId, runId, files?)`：`files` 缺省或为空表示全部；只处理 `Run.changeSet.files`。
- 有写前快照的文件恢复原内容，新建文件删除；变更集外路径返回 `skipped`，单文件失败不影响其余。
- 不校验「当前内容是否仍等于本轮结果」：回滚会覆盖本轮之后的用户手改，UI 必须提示（7.6）。

---

## 6. 错误模型应用约定

机制错误结构 `RpcErrorInfo` 与保留码见 rpc 包文档 §8。应用侧约定：

- 业务错误码带服务前缀（如 `chat.LLM_FAILED`），禁止 `RPC_` 前缀
- `chat.BUSY` / `chat.CLOSED` / `chat.NOT_INITIALIZED` 是三类可区分的会话状态错误；init 前的 `send` 不再落到 `RPC_HANDLER_ERROR`
- `chat.LLM_FAILED` 的 `SendResult` 透传 `kind / retryable / attempts / hint`，UI 按 `kind` 提示、按 `retryable` 决定是否展示重试入口，不解析文案
- UI 对 `aborted` 终局静默复位（取消是独立终局态，不是错误）

---

## 7. 客户端与双环境

- 客户端装配入口 `web/src/bridge/index.ts`：创建 `createRpcClient<MainServices>()`，
  流式方法清单用 `satisfies StreamMethodsOf<MainServices>` 与契约绑定（机制见 rpc 包文档 §9）
- 纯浏览器（无 preload）下走 `bridge/mock.ts`：基于 `@code-agent/rpc/mock` 通用框架声明业务场景，
  client 与句柄一行不改跑在浏览器里，UI 可独立调试

---

## 8. 后续变更

- **rpc-communication-v2（Phase 0）✅ 已完成**：Server Streaming 终局机制重写（帧二态 / 终局三态 /
  双形态工厂 / 终局锁）+ 错误结构单源化 + 注册收口；Agent 主流程为第一个使用方（深接入）。
  规格与决策记录：[changes/rpc-communication-v2/](../changes/002-rpc-communication-v2/spec.md)
- **Phase 1 ✅ 已完成**：RPC 机制抽离为独立 workspace 包 `libs/rpc`（`@code-agent/rpc`，
  protocol / main / preload / renderer / mock 五个 subpath），`packages/shared` → `packages/contracts`
  （`@code-agent/contracts`）更名同批完成；行为零变化，Router 测试随包迁移。
  初版落地于 `packages/` 平级，后与 fetch-sse-client 一并归入 `libs/`（通用基础库目录，与业务包维护解耦）。
- **Phase 2 ✅ 已完成**：rpc 包独立构建（ESM + CJS 双格式 + 单份 dts）、最小示例工程
  （`libs/rpc/examples/electron-basic`）、版本与 CHANGELOG、README 英文/中文与发布元数据
  （包名中性化与去 `private` 留待实际发布前执行），见
  [005-release-readiness](../../../../libs/rpc/openspec/changes/005-release-readiness/spec.md)。
- **chat-session ✅ 已完成**：会话保持（Agent 复用 / 重建条件 / 忙锁）+ 工具确认门控桥接
  （onConfirm ↔ confirmTool）+ 取消收口，见 [changes/003-chat-session/](../changes/003-chat-session/spec.md)。

## 9. 变更记录

- 2026-12：ChatService 增加 `chat.getRunDiff`（§5.8）：以 `Run.changeSet` 为索引，
  快照为变更前、工作区为变更后，只读返回逐文件差异。记录见
  [changes/009-change-review-and-snapshot/change.md](../changes/009-change-review-and-snapshot/change.md)。
- 2026-12：ChatService 增加 `getVerificationSetup` / `confirmVerification`（§5.7）：
  探测只产出建议，确认后由宿主写 `.agent/verification.json`。记录见
  [changes/008-project-memory-and-verification/change.md](../changes/008-project-memory-and-verification/change.md)。
- 2026-12：第七期 7.8 落地：`chat.getRunTrace(sessionId, runId)` 接入宿主轨迹读写（§5.6），
  web「Run 详情」的运行页签展示结构轨迹与崩溃提示。记录见
  [changes/009-change-review-and-snapshot/change.md](../changes/009-change-review-and-snapshot/change.md)。
- 2026-11：第四期引擎健壮性接入：`chat.NOT_INITIALIZED` 业务码；确认早到决议缓冲（30s TTL）；
  `chat.LLM_FAILED` 透传 `kind/retryable/attempts/hint`；取消改为「立即关闭流 + 内核后台排空收口」（§5.5）。
  复审记录见 [changes/006-engine-resilience/change.md](../changes/006-engine-resilience/change.md)。
- 2026-11：ChatService 增加 `listSessions` / `getTranscript` / `createSession`；恢复失败随列表返回，
  历史流水为只读文本视图（§5.4）。复审记录见
  [changes/005-persistence-and-recovery/change.md](../changes/005-persistence-and-recovery/change.md)。
- 2026-10：机制设计内容迁出至 [libs/rpc/openspec/systems/rpc.md](../../../../libs/rpc/openspec/systems/rpc.md)，
  本文档瘦身保留应用组装视图（服务清单 / 装配 / 业务语义接入 / 变更历史）。
