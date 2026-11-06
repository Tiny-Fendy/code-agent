# 会话内核（Session Kernel） — 需求规格 (spec.md)

> 所属系统：[session.md](../../systems/session.md)（概念定义）
> 状态：**已完成（Phase 2 — S 任务）**
> 设计方案见 [design.md](./design.md)，任务拆解见 [tasks.md](./tasks.md)。
>
> **范围说明**：本变更只覆盖 `packages/agent-core`。原跨包任务已按子工程拆分：
> 契约见 `contracts/openspec/changes/001-session-types`，
> 宿主见 `electron-main/openspec/changes/004-session-host`，
> UI 见 `web/openspec/changes/002-session-binding`。

## 1. 背景

第一期会话概念散落，agent-core 侧最核心的问题是：`Agent` 实例隐式承担会话，
却没有身份、状态与恢复能力。

- `Agent.run()` 只是无状态编排，上下文全部堆在 `ContextManager` 里；
- 宿主想在多轮之间恢复上下文，只能复用同一个 `Agent` 实例；
- 中断后历史是否合法、能否继续，没有统一判定点。

本变更在内核层把"会话"提升为一等概念，Agent 保持无会话。

## 2. 目标与非目标

**目标**

- 定义 `Session` 内核：身份、scope、状态机、Turn 编排、事件盖戳；
- Agent 保持无会话概念，仅通过最小扩展支持恢复与观察；
- 通过端口契约让内核零 IO、零 UI、零平台依赖；
- 修掉"确认回调缺失即放行"的安全缺陷；
- 提供内存 `SessionStore`，作为测试与宿主过渡实现。

**非目标**

- 契约类型定义与 RPC 暴露（`contracts/001-session-types`）；
- Electron 宿主接入（`electron-main/004-session-host`）；
- web 侧会话绑定（`web/002-session-binding`）；
- 多会话并发、会话切换 UI、历史列表（依赖 A）；
- CLI / 无头宿主实现（仅保留契约）；
- 真实磁盘存储（由 A 实现 `SessionStore` 适配器）。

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
| F4 | `startTurn(input)` 返回异步事件流，终局为 `TurnResult`（含 `turnId` 与终局结果） |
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

### 3.6 安全与约束

| ID | 需求 |
|----|------|
| F22 | 会话流水属于敏感数据；日志中的消息与命令输出必须截断脱敏 |
| F23 | 内核不得依赖 Electron / RPC / React / 文件系统 |

## 4. 非功能需求

- N1：纯 TypeScript，不引入新的运行时依赖；
- N2：新增逻辑单测覆盖状态机、Turn 编排、轮次记账、恢复、fail-closed；
- N3：既有 agent-core 测试零回退。

## 5. 验收清单

- [x] 非法状态转移（busy / closed）抛对应错误
- [x] abort 后 Session 回到 `idle`，下一轮可正常执行
- [x] `close()` 幂等，之后 `startTurn` 抛 `SessionClosedError`
- [x] 确认端口缺失时，需要确认的工具返回拒绝而非执行
- [x] 内存 store 下：两轮对话 → 重建 Session → 历史与原来一致
- [x] 存在未终局 Turn 时，加载后该轮标记 `interrupted`
- [x] 事件流中每条事件都带正确的 `sessionId` / `turnId`
- [x] `pnpm typecheck` 与本包测试通过
