# 会话宿主接入（SessionHost） — 需求规格 (spec.md)

> 拆分自 agent-core `011-session-kernel`（全局 T6 的 electron-main 部分 / F22、F23）。
> 状态：**已完成**
> 设计方案见 [design.md](./design.md)，任务拆解见 [tasks.md](./tasks.md)。

## 1. 背景

第一期 `ChatSession` 自己维护 `busy` 布尔与 `dirty` 标记：

- 忙锁在宿主层，跨宿主无法复用；
- `dirty` 靠"tool_call 未闭环"启发式判断，重建即丢全部上下文；
- 配置或项目路径变化就重建 Agent，语义上是"隐式换会话"；
- 确认键只有 `toolCallId`，多会话时存在串权风险。

agent-core 的 `011-session-kernel` 把状态机、Turn 编排与持久化端口下沉到内核后，
宿主侧需要改为"只提供能力"的薄适配层。

## 2. 范围

只改 `packages/electron-main`：

1. `src/rpc/services/ChatSession.ts` → `SessionHost.ts`；
2. `ChatServiceImpl` 改为持有 `SessionHost`，新增 `getSession`；
3. `registerServices` 组合根预热会话；
4. 删除旧 `ChatSession` 及其测试，新建/重写对应测试。

不在本包实现状态机、持久化（内存 store 过渡）与 UI。

## 3. 功能需求

| ID | 需求 |
|----|------|
| E1 | `SessionHost` 持有内核 `Session` 与 `SessionPorts`（store / confirm / logger / clock / ids） |
| E2 | 创建会话时快照 `{ workspace, configSnapshot }`；workspace 缺省 `process.cwd()`；快照不含 `apiKey` |
| E3 | 配置或项目路径变更**不重建**会话，只对下一个会话生效 |
| E4 | 确认待决表键为 `sessionId:turnId:toolCallId`；`confirm(toolCallId, ok)` first-wins，未知/重复决议静默 |
| E5 | `abort()` 先把待决确认按拒绝收口，再中断内核 |
| E6 | 消费方强制 `return`（RPC 取消）时驱动内核中断收口，不留下 `aborting` 悬挂 |
| E7 | `ChatServiceImpl` 把 `SessionBusyError` / `SessionClosedError` 映射为 `chat.BUSY` / `chat.CLOSED` 失败流 |
| E8 | 内核终局 `failed` → `llmFailed`，`interrupted` → `aborted` |
| E9 | `ChatService.getSession()` 返回内核 `SessionInfo` |
| E10 | 组合根启动时预热会话，保证 `send` / `getSession` 同步可用；创建失败允许后续重试 |
| E11 | 删除 `ChatSession` 的 `busy` / `dirty` 逻辑 |

## 4. 非功能需求

- N1：`SessionHost` 不依赖 Electron / RPC，可纯 TS 单测；
- N2：会话工厂可注入，测试用假会话验证宿主职责；
- N3：既有 electron-main 测试更新后全绿。

## 5. 安全约束

- scope 快照**绝不写入 apiKey**（对应安全红线 R1）；
- 确认 fail closed：待决确认在取消、异常、终局时统一按拒绝收口；
- 确认键包含 `sessionId` 与 `turnId`，避免跨会话/跨轮串权。

## 6. 验收清单

- [x] `send` / `confirm` / `abort` 行为与第一期端到端一致
- [x] 忙锁由内核拒绝，RPC 面得到 `chat.BUSY` 业务码
- [x] `getSession` 返回 `sessionId` / `status` / `scope`
- [x] 连续两轮复用同一会话，输入按序累积
- [x] 消费方强制 return 后无待决确认、无悬挂状态
- [x] electron-main 测试全绿（72）
