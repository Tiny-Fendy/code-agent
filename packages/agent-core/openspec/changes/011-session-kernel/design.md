# 会话内核（Session Kernel）- 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) F1–F27。
> 概念定义：[session.md](../../systems/session.md)。

## D1. 模块划分

```text
packages/contracts/src/session/
  index.ts          # SessionId / TurnId / SessionStatus / SessionEvent / TurnOutcome

packages/agent-core/src/session/
  types.ts          # SessionScope / SessionMeta / TurnHeader / TurnRecord / SummaryRecord / TurnResult
  ports.ts          # SessionStore / SessionPorts / ToolConfirmRequest
  errors.ts         # SessionBusyError / SessionClosedError / SessionNotFoundError
  ids.ts            # IdFactory + 默认 UUID 实现
  Session.ts        # 内核
  stores/
    InMemorySessionStore.ts   # 测试与 electron 过渡期用
  index.ts          # 对外导出

packages/agent-core/test/session/
  session.state.test.ts
  session.turn.test.ts
  session.recovery.test.ts
  in-memory-store.test.ts
```

依赖方向：`contracts ← agent-core`，`session/` 只依赖 `agent/` 与 `llm/` 的类型，不反向侵入。

## D2. Agent 的最小扩展

Agent 仍不感知会话，只增加三个可选钩子与一处安全修正：

```ts
interface AgentOptions {
  // 已有字段保持不变
  initialMessages?: ChatMessage[];                  // 恢复用，system 之后注入
  onMessage?: (message: ChatMessage) => void;       // ContextManager.addMessage 后回调
  onSummary?: (summary: string) => void;            // ContextManager.compact 后回调
}
```

- `initialMessages`：构造 ContextManager 后，在 system prompt 之后逐条 `addMessage`。
- `onMessage`：`ContextManager.addMessage` 的成功路径末尾回调；`compact` 替换摘要时不触发。
- `onSummary`：`maybeCompactContext` 中 `cm.compact(summary)` 之后调用，供 Session 落摘要记录。

**确认端口 fail closed**（对应安全红线 R7）：

```ts
// 旧：确认回调存在才创建 gate，缺失即放行
if (requiresConfirmation && this.onConfirm) { ... }

// 新：需要确认就一定走 gate；端口缺失或异常按拒绝
if (requiresConfirmation) {
  const decision = this.onConfirm
    ? await this.onConfirm({ ... })
    : { approved: false, reason: '确认能力不可用' };
  if (!decision.approved) { ...以拒绝结果回灌... }
}
```

影响面：既有依赖"未注入时自动放行"的单测需要显式注入允许回调；这是预期的行为修正。

## D3. Session 与 Agent 的构造

```ts
interface SessionOptions {
  scope: SessionScope;
  ports: SessionPorts;
  agent: Omit<AgentOptions, 'onConfirm' | 'onAskUser' | 'onMessage' | 'onSummary' | 'initialMessages'>;
  loaded?: LoadedSession;   // 恢复路径
}
```

Session 在构造时创建唯一 Agent，并把端口适配成 Agent 回调：

| Agent 回调 | 来源 |
|-----------|------|
| `onConfirm` | Session 包装的 `ports.confirm`（负责状态切换） |
| `onAskUser` | `ports.askUser`（未提供时保持 Agent 现有降级） |
| `onMessage` | Session 的轮次记账 |
| `onSummary` | Session 的摘要落盘 |
| `initialMessages` | `loaded` 重放结果 |

## D4. 状态机实现

单一 `status` 字段 + 合法转移表：

```text
idle            → running | closed
running         → awaiting_confirm | aborting | idle | closed
awaiting_confirm→ running | aborting | closed
aborting        → idle | closed
closed          → ∅
```

- `startTurn` 仅在 `idle` 可用，否则 `SessionBusyError` / `SessionClosedError`。
- 确认包装器负责进入/退出 `awaiting_confirm`：

```ts
const confirm = async (req) => {
  this.#setStatus('awaiting_confirm');
  try {
    return await this.ports.confirm(req);
  } catch {
    return { approved: false, reason: '确认端口异常' };
  } finally {
    if (this.status === 'awaiting_confirm') this.#setStatus('running');
  }
};
```

`finally` 中先判断当前状态，避免 abort 期间把 `aborting` 误改回 `running`。

- `abort()`：`running` / `awaiting_confirm` → `aborting` 并调用 `agent.abort()`；Turn 生成器结束时回到 `idle`。
- `close()`：置 `closed`、调用 `agent.abort()`、更新 store 状态；幂等。

## D5. 事件盖戳

不改 `AgentEvent` 的内部结构，在 contracts 中定义交叉类型：

```ts
export type SessionEvent = AgentEvent & {
  sessionId: SessionId;
  turnId: TurnId;
};
```

Session 对 Agent 的每条事件做浅拷贝并附加两个字段，再向外 yield。RPC 流与 web 端按现有逻辑消费，新增字段向后兼容（web 可暂不读取）。

## D6. Turn 执行时序

```text
若 status !== idle → 抛错
turnId = ids.nextTurn()
index  = meta.turnCount + 1
status = running
store.appendTurnHeader({ turnId, index, input, startedAt })      // write-ahead
recording = true
try {
  for await (event of agent.run(input)) yield stamp(event, sessionId, turnId)
  result = 生成器返回值（SendResult）
} catch (err) {
  result = 映射为失败终局
} finally {
  recording = false
  store.finalizeTurn({ ...header, endedAt, outcome, messages: recorded })
  status = idle
}
```

- 若 `close()` 在轮次中发生，`finally` 不把状态改回 `idle`。
- 进程崩溃时：header 已落盘、记录未补全 → 加载时判为 `interrupted`。

## D7. 轮次记账

- Session 维护 `recording` 标志与 `recorded: ChatMessage[]`。
- `onMessage` 回调仅在 `recording === true` 时收集，避免把 `initialMessages`（恢复注入）计入当前轮。
- Turn 结束时把 `recorded` 写入记录；消息归属唯一，不依赖 Agent 的历史切片（压缩会打乱索引）。

## D8. 摘要与恢复

- `onSummary` 触发时，Session 追加 `SummaryRecord`：

```ts
interface SummaryRecord {
  coveredBeforeTurnIndex: number;   // 当前进行中的 Turn index
  text: string;
  createdAt: number;
}
```

含义：该摘要覆盖"index 小于当前轮"的所有内容。当前轮的保留尾部可能被重复保留，但不会丢失。

- 恢复只取**最后一条摘要**（后续压缩天然覆盖先前摘要），重放顺序：

```text
system prompt（由 AgentOptions 重新生成）
→ 摘要伪消息（复用 ContextManager 的 SUMMARY_PREFIX 构造）
→ index >= coveredBeforeTurnIndex 的所有 Turn 的消息
```

- 摘要消息构造抽成 `ContextManager.createSummaryMessage(text)` 并在 `compact` 内复用，避免两处格式漂移。

## D9. 持久化端口

```ts
interface SessionStore {
  create(meta: SessionMeta): Promise<void>;
  appendTurnHeader(sessionId: SessionId, header: TurnHeader): Promise<void>;
  finalizeTurn(sessionId: SessionId, record: TurnRecord): Promise<void>;
  appendSummary(sessionId: SessionId, summary: SummaryRecord): Promise<void>;
  updateStatus(sessionId: SessionId, status: SessionStatus, updatedAt: number): Promise<void>;
  load(sessionId: SessionId): Promise<LoadedSession>;
  list(): Promise<SessionMeta[]>;
}
```

`LoadedSession = { meta, turns, summaries }`，`turns` 按 `index` 升序，`summaries` 按 `createdAt` 升序。

本变更提供 `InMemorySessionStore`：
- agent-core 单测使用；
- electron `SessionHost` 过渡期使用（真实 JSON 目录存储在 A 任务实现并替换）。

## D10. 错误类型

| 错误 | 触发 |
|------|------|
| `SessionBusyError` | 非 `idle` 时 `startTurn` |
| `SessionClosedError` | `closed` 后 `startTurn` |
| `SessionNotFoundError` | `load` 无对应会话 |

## D11. contracts 与 RPC 暴露

- `contracts/src/session/index.ts` 导出：`SessionId`（branded string 或 `string` 别名）、`TurnId`、`SessionStatus`、`SessionEvent`、`TurnOutcome`。
- `ChatService` 增加 `getSession(): Promise<{ sessionId, status, scope }>`；web 挂载时调用一次，`Conversation.id` 使用返回值。
- 流式 `send` 不变；事件中已带 `sessionId` / `turnId`，web 可用其对账。

## D12. electron 接入

- `ChatSession` 重命名 `SessionHost`：持有 `Session` + `SessionPorts`，删除 `busy` / `dirty` 逻辑。
- 确认路由：`pendingConfirms` 键改为 `${sessionId}:${turnId}:${toolCallId}`。
- scope 来自当前 `configSnapshot + projectPath`；配置/工作区变更时不重建 Agent，只标记"下一个会话生效"。
- `ChatServiceImpl` 初始化时创建一个 `SessionHost`，对外透传 `sessionId`。

## D13. 测试策略

- 纯逻辑单测：状态转移表、busy/closed、abort 回 idle、轮次记账、摘要与重放、内存 store。
- Agent 扩展单测：`initialMessages` 注入顺序、`onMessage` 触发点、`onSummary` 触发、确认缺失时拒绝。
- electron：`SessionHost` 用假 store + 假 confirm，断言 RPC `send` / `confirm` / `abort` 行为。
- 回归：既有 agent-core / electron 测试全部通过；受影响用例显式注入确认回调。

## D14. 风险与取舍

| 取舍 | 说明 |
|------|------|
| 配置变更不作用于当前会话 | scope 固定带来的必然结果；功能层用"新建会话"承接 |
| 恢复可能略冗余 | 摘要覆盖边界按 Turn 粒度，可能重复保留少量消息，但不会丢失 |
| 内存 store 过渡 | electron 在 A 完成前不落盘；崩溃后会话丢失，属已知限制 |
| 确认语义收紧 | 既有"未注入即放行"的测试需要改，属安全修正而非回归 |
