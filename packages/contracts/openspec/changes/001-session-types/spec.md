# 会话类型与 getSession 契约 — 需求规格 (spec.md)

> 拆分自 agent-core `011-session-kernel`（全局 T1 / F25，及 F24 的契约部分）。
> 状态：**已完成**
> 设计方案见 [design.md](./design.md)，任务拆解见 [tasks.md](./tasks.md)。

## 1. 背景

会话概念跨三个进程边界：agent-core 内核生成身份、electron-main 宿主注入能力、web 渲染投影。
在本次变更前，`contracts` 只有 `AgentEvent` / `SendResult`，没有会话身份与状态类型，导致：

- 宿主无法在不依赖 agent-core 实现的前提下描述会话；
- web 拿不到真实 `sessionId`，`Conversation.id` 只能是常量。

## 2. 范围

只改 `packages/contracts`：

1. 新增 `src/session/index.ts`，定义会话维度的共享类型；
2. 在包入口导出；
3. `ChatService` 增加 `getSession()` 只读查询。

不在本包实现状态机、持久化与任何运行时逻辑。

## 3. 功能需求

| ID | 需求 |
|----|------|
| C1 | 定义 `SessionId` / `TurnId`（字符串别名，保持结构类型可序列化） |
| C2 | 定义 `SessionStatus`：`idle \| running \| awaiting_confirm \| aborting \| closed` |
| C3 | 定义 `TurnOutcome`，与既有 `SendResult` 的终局分类对齐 |
| C4 | 定义 `SessionEvent = AgentEvent & { sessionId; turnId }`，不修改 `AgentEvent` 内部结构 |
| C5 | 定义 `SessionScope = { workspace; configSnapshot }`，作为创建时固定的作用域快照 |
| C6 | 定义 `SessionInfo = { sessionId; status; scope }`，作为宿主对外的只读视图 |
| C7 | `ChatService` 增加 `getSession(): Promise<SessionInfo>` |

## 4. 非功能需求

- N1：纯类型，不引入运行时依赖、不新增导出函数；
- N2：不 re-export RPC 协议内部类型（信封、trace 等仍由 `libs/rpc` 拥有）；
- N3：`SessionEvent` 对既有消费方向后兼容——新增字段，不删改 `AgentEvent`。

## 5. 安全约束

- `SessionScope.configSnapshot` 只允许非敏感字段，**不得包含 `apiKey`**；
  apiKey 仍由宿主侧 `AgentConfig` 在内存中持有，不进入可持久化的 scope。

## 6. 验收清单

- [x] `pnpm -F @code-agent/contracts typecheck` 通过
- [x] 包入口可导入全部会话类型
- [x] `SessionScope` 类型中不出现凭据字段
- [x] 无新增运行时依赖
