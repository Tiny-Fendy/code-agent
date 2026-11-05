# 会话内核（Session Kernel）- 任务拆解 (tasks.md)

> 需求见 [spec.md](./spec.md)，决策见 [design.md](./design.md)。
> 执行顺序：T1 → T2 → T3 → T4 → T5 → T6 → T7，T4/T5 可并行准备但合并前需串行验证。

## T1. contracts：会话类型

**文件**
- 新增 `packages/contracts/src/session/index.ts`
- 修改 `packages/contracts/src/index.ts`（导出）

**内容**
- `SessionId` / `TurnId`（字符串别名或 branded）
- `SessionStatus`：`idle | running | awaiting_confirm | aborting | closed`
- `SessionEvent = AgentEvent & { sessionId; turnId }`
- `TurnOutcome`：与既有 `SendResult` 终局对齐

**验收**
- `pnpm -F @code-agent/contracts typecheck` 通过
- 不引入运行时依赖，不 re-export RPC 协议类型

## T2. agent-core：Agent 最小扩展与确认 fail closed

**文件**
- 修改 `src/agent/types.ts`（`AgentOptions`）
- 修改 `src/agent/Agent.ts`（注入 `initialMessages`、回调钩子、确认逻辑）
- 修改 `src/context/ContextManager.ts`（`addMessage` 通知、`createSummaryMessage`）
- 新增/修改 `test/agent/*`（确认语义、恢复注入、钩子）

**内容**
- `initialMessages`：system 之后逐条注入
- `onMessage`：正常追加消息后回调；`compact` 替换时不触发
- `onSummary`：`compact(summary)` 后回调
- 确认：`requiresConfirmation` 为真时，`onConfirm` 缺失或抛错一律按拒绝

**验收**
- 未注入确认回调 + 高危工具 → 拒绝结果，工具未执行
- 注入拒绝回调 → 同样不执行
- `initialMessages` 顺序正确（system 在最前）
- 既有测试更新后全绿（受影响用例显式注入允许回调）

## T3. agent-core：session 骨架

**文件**
- 新增 `src/session/types.ts`、`ports.ts`、`errors.ts`、`ids.ts`、`index.ts`
- 新增 `src/session/stores/InMemorySessionStore.ts`
- 新增 `test/session/in-memory-store.test.ts`

**内容**
- `SessionScope` / `SessionMeta` / `TurnHeader` / `TurnRecord` / `SummaryRecord` / `TurnResult`
- `SessionPorts`、`SessionStore`、`ToolConfirmRequest`
- `SessionBusyError` / `SessionClosedError` / `SessionNotFoundError`
- `IdFactory` 默认 UUID
- 内存 store：create / header / finalize / summary / status / load / list

**验收**
- store 的 header → finalize → load 往返一致
- `list` 按创建时间稳定排序
- 单测覆盖空会话、只有 header 的会话

## T4. agent-core：Session 状态机与 Turn 编排

**文件**
- 新增 `src/session/Session.ts`
- 新增 `test/session/session.state.test.ts`、`session.turn.test.ts`

**内容**
- `Session.create` / `Session.load`
- 状态机与合法转移表
- `startTurn`：忙锁判断、turnId、header 落盘、事件盖戳、轮次记账、终局补全
- 确认端口包装（进入/退出 `awaiting_confirm`）
- `abort()` / `close()`

**验收**
- 非法转移抛 `SessionBusyError` / `SessionClosedError`
- abort 后回 `idle`，下一轮成功
- 事件全部带 `sessionId` / `turnId`
- 轮次记账只包含本轮新增消息
- `close()` 幂等；关闭后不可再 startTurn

## T5. agent-core：摘要与恢复

**文件**
- 修改 `src/session/Session.ts`（`onSummary` 落盘）
- 新增 `test/session/session.recovery.test.ts`

**内容**
- 摘要记录 `coveredBeforeTurnIndex`
- `load` 时：header-only 的 Turn 标记 `interrupted`
- 重放：system → 最后摘要 → 其后 Turn 的消息
- Agent 以 `initialMessages` 恢复

**验收**
- 两轮对话 + 一次摘要 → 重建后消息顺序与摘要位置正确
- 存在未终局 Turn → 标记 `interrupted` 且不进入上下文
- 无摘要时按全量流水恢复

## T6. electron-main：SessionHost 接入与 RPC 暴露

**文件**
- 重命名/重构 `src/rpc/services/ChatSession.ts` → `SessionHost.ts`
- 修改 `src/rpc/services/ChatServiceImpl.ts`、`services/index.ts`
- 修改 `packages/contracts/src/rpc/*`（`chat.getSession`）
- 修改 web `application/ChatSessionService.ts`、`domain/conversation/Conversation.ts`
- 更新相关测试

**内容**
- `SessionHost` 持 `Session` + 端口（内存 store、确认桥、日志、时钟、ID）
- 删除 `busy` / `dirty`；确认键改 `sessionId:turnId:toolCallId`
- scope 取 configSnapshot + projectPath
- `chat.getSession` 返回 `{ sessionId, status, scope }`
- web 挂载时取 sessionId，`Conversation.id` 不再用 `'default'`

**验收**
- RPC `send` / `confirm` / `abort` 行为与现有端到端一致
- busy 由内核拒绝，错误可被 UI 正确呈现
- web 端 Conversation 使用后端 sessionId
- electron-main 既有 69 个测试更新后全绿

## T7. 文档同步与全量验证

**文件**
- `openspec/systems/session.md`（如有实现偏差回填）
- `openspec/systems/agent-engine.md`（Agent 新钩子）
- `docs/phase2-outline.md`（S 状态）

**验收**
- `pnpm typecheck`、`pnpm -r test` 全绿
- 文档与实现无矛盾
- 生产构建无新增依赖

## 不在本次做

- JSON 目录存储与迁移（A 任务）
- 多会话管理 UI、历史列表
- CLI / 无头宿主
- 会话 fork、跨设备同步
