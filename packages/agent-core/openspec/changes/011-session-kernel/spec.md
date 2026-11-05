# 会话内核（Session Kernel）- 需求规格 (spec.md)

> 所属系统：[session.md](../../systems/session.md)（概念定义）
> 状态：**设计中（Phase 2 — S 任务）**
> 设计方案见 [design.md](./design.md)，任务拆解见 [tasks.md](./tasks.md)。

## 1. 背景

第一期会话概念散落三层，且没有任何一层叫 `Session`：

- agent-core 的 `Agent` 实例隐式承担会话（无 ID、无状态枚举、无持久化）；
- electron-main 的 `ChatSession` 用 `busy` 布尔 + `dirty` 重建管理运行态，确认键只有 `toolCallId`；
- web 的 `Conversation.id` 恒为 `'default'`，无法与后端会话对齐。

本变更把"会话"提升为 agent-core 的一等概念，并确立它与 Agent、宿主、持久化的边界。

## 2. 目标与非目标

**目标**

- 定义 `Session` 内核：身份、scope、状态机、Turn 编排、事件盖戳；
- Agent 保持无会话概念，仅通过最小扩展支持恢复与观察；
- 通过端口契约让内核零 IO、零 UI、零平台依赖；
- 修掉"确认回调缺失即放行"的安全缺陷；
- 让 electron 与 RPC 能拿到真实 `sessionId`。

**非目标**

- 多会话并发、会话切换 UI、历史列表（功能层，依赖 A）；
- CLI / 无头宿主实现（仅保留契约）；
- 多客户端广播、断线补齐、会话 fork；
- 真实磁盘存储（由 A 实现 `SessionStore` 适配器，本变更只提供内存实现）。

## 3. 功能需求

### 3.1 身份与 scope

| ID | 需求 |
|----|------|
| F1 | 创建 Session 时由内核生成 `sessionId`；生成器通过 `IdFactory` 注入，默认 UUID v4 |
| F2 | `scope = { workspace, configSnapshot }` 为创建参数，创建后**不可变** |
| F3 | scope 变更不作用于已有 Session；调用方必须新建 Session |

### 3.2 Turn

| ID | 需求 |
|----|------|
| F4 | `startTurn(input)` 返回异步事件流，终局为 `TurnResult`（含 `turnId` 与 `SendResult`） |
| F5 | 每轮生成独立 `turnId`，由 `IdFactory` 产生 |
| F6 | Turn 记录包含 `turnId / index / input / startedAt / endedAt / outcome / messages` |
| F7 | 每条对外事件携带 `sessionId` 与 `turnId`，且不修改 `AgentEvent` 内部结构 |

### 3.3 状态机

| ID | 需求 |
|----|------|
| F8 | 状态集合为 `idle / running / awaiting_confirm / aborting / closed` |
| F9 | 非 `idle` 状态调用 `startTurn` 抛 `SessionBusyError`；`closed` 后抛 `SessionClosedError` |
| F10 | `abort()` 只终止当前 Turn，结束后 Session 回到 `idle`，可继续下一轮 |
| F11 | `close()` 幂等；`closed` 为终态，只读，不可再 `startTurn` |
| F12 | Turn 失败只影响该轮，Session 不进入失败态 |

### 3.4 与 Agent 的关系

| ID | 需求 |
|----|------|
| F13 | Session 与 Agent **1:1 持有**，Agent 随 Session 构造，不跨 Session 复用 |
| F14 | 内核向 Agent 注入：确认端口、消息观察、摘要观察 |
| F15 | Agent 不感知 `sessionId / turnId`，也不参与持久化与状态管理 |
| F16 | 恢复时通过 `initialMessages` 将历史注入新建的 Agent |

### 3.5 端口与持久化

| ID | 需求 |
|----|------|
| F17 | `SessionPorts` 包含 `store / confirm / logger / clock / ids`；`askUser` 可选 |
| F18 | `confirm` 为必填能力；缺失或抛错时高危工具**一律拒绝**（fail closed） |
| F19 | Turn 开始先写 header（write-ahead），终局后补全记录 |
| F20 | 加载时发现"已开始未终局"的 Turn，标记为 `interrupted`，Session 置 `idle` |
| F21 | 加载恢复顺序：system prompt → 最后一条摘要 → 其后所有 Turn 的消息 |

### 3.6 宿主与协议

| ID | 需求 |
|----|------|
| F22 | electron `ChatSession` 重构为 `SessionHost`，忙锁由 Session 负责 |
| F23 | 确认决议键为 `sessionId:turnId:toolCallId` |
| F24 | RPC `chat` 能向 web 暴露当前 `sessionId`（新增 `chat.getSession` 或 `send` 首帧携带） |
| F25 | contracts 导出 `SessionId / TurnId / SessionStatus / SessionEvent` |

### 3.7 安全与约束

| ID | 需求 |
|----|------|
| F26 | 会话流水属于敏感数据；日志中的消息与命令输出必须截断脱敏 |
| F27 | 内核不得依赖 Electron / RPC / React / 文件系统 |

## 4. 非功能需求

- N1：纯 TypeScript，不引入新的运行时依赖。
- N2：新增逻辑单测覆盖状态机、Turn 编排、轮次记账、恢复、fail-closed。
- N3：既有 241 个 agent-core 测试零回退。

## 5. 验收清单

- [ ] 非法状态转移（busy / closed）抛对应错误
- [ ] abort 后 Session 回到 `idle`，下一轮可正常执行
- [ ] `close()` 幂等，之后 `startTurn` 抛 `SessionClosedError`
- [ ] 确认端口缺失时，需要确认的工具返回拒绝而非执行
- [ ] 内存 store 下：两轮对话 → 重建 Session → 历史与原来一致
- [ ] 存在未终局 Turn 时，加载后该轮标记 `interrupted`
- [ ] 事件流中每条事件都带正确的 `sessionId` / `turnId`
- [ ] electron 侧 RPC 能读到 `sessionId`，web 端不再使用 `'default'`
- [ ] `pnpm typecheck` 与全包测试通过
