# 会话宿主接入（SessionHost） — 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) E1–E11。
> 内核概念与端口契约：[agent-core session.md](../../../../agent-core/openspec/systems/session.md)。
> 历史方案（第一期 `ChatSession`）：[003-chat-session](../003-chat-session/design.md)。

## D1. 模块划分

```text
packages/electron-main/src/rpc/services/
  SessionHost.ts        # 会话宿主：创建/加载、scope 快照、确认桥、取消收口
  ChatServiceImpl.ts    # RPC 适配：事件桥接、终局映射、业务码
  index.ts              # registerServices：组合根，预热会话
packages/electron-main/test/rpc/services/
  SessionHost.test.ts
  ChatServiceImpl.test.ts
```

依赖方向：`SessionHost → agent-core（Session / SessionPorts）`、
`ChatServiceImpl → SessionHost + contracts`。宿主不反向要求内核感知 RPC。

## D2. 职责边界

| 关注点 | 归属 |
|--------|------|
| 状态机、忙锁、Turn 编排、事件盖戳 | agent-core `Session` |
| scope 快照、确认桥接、取消收口、存储适配 | `SessionHost` |
| 事件/终局翻译、业务码、RPC 流包装 | `ChatServiceImpl` |

`SessionHost` 不做业务校验，只做宿主能力映射；这样 CLI / 无头宿主可实现另一套宿主而不复制内核。

## D3. 会话创建与复用

```ts
private session: SessionLike | null
private sessionPromise: Promise<SessionLike> | null

ensureSession():
  session 存在 → 直接返回
  sessionPromise 存在 → 等待同一个 Promise（避免并发创建）
  否则创建，失败时清空 sessionPromise 允许重试
```

- 组合根 `registerServices` 调 `init()` 预热，使 `send` / `getSession` 能同步取到会话；
- 创建参数来自 `config.getCached()` + `project.projectPath`；
- scope 只记录 `model / baseUrl / temperature / maxTokens`，不记录 apiKey。

**配置变更语义**：`SessionHost` 不监听配置变化。变更只影响下一个新建会话（本期单会话，
即下次启动）。这与第一期"变更即重建、丢历史"相反，属于有意收紧。

## D4. 确认桥接

```ts
interface PendingConfirm {
  request: ToolConfirmRequest;     // 含 sessionId / turnId / toolCall
  resolve: (ok: boolean) => void;
}

confirmKey = `${sessionId}:${turnId}:${toolCall.id}`
```

- 内核确认端口被调用时登记 Promise 并挂起；
- UI 决议按 `toolCallId` 命中待决项，first-wins；未知或已过期 id 记 warn 并忽略；
- 同一完整键重复请求时，旧等待按拒绝收口（覆盖而不是并存）；
- `abort` / `close` / 正常终局 / 生成器异常统一走 `settleConfirms(false)`。

## D5. 取消收口

RPC 取消链路有两层：

1. `createRpcStream` 的 `onAbort` → `host.abort()`（主动）；
2. 消费方强制 `return` → 包装器 `finally`（被动）。

```ts
private async *run(session, message) {
  const inner = session.startTurn(message);
  try {
    while (true) {
      const next = await inner.next();
      if (next.done) return next.value;
      yield next.value;
    }
  } finally {
    this.settleConfirms(false);
    void inner.return(undefined).catch(() => {});
  }
}
```

被动路径必须显式 `inner.return()`：否则内核生成器停在 `yield`，状态可能永久留在
`running` / `awaiting_confirm`。测试中已验证 `return` 与 `abort` 的组合行为。

## D6. RPC 适配

| 场景 | RPC 表现 |
|------|---------|
| 内核事件 | 原样转发（已带 `sessionId` / `turnId`，契约侧 `AgentEvent` 兼容） |
| 内核终局 `completed` / `finished` / `maxSteps` / `aborted` | 原样作为 `SendResult` |
| 内核终局 `failed` | 映射为 `llmFailed`（带 message） |
| 内核终局 `interrupted` | 映射为 `aborted` |
| `SessionBusyError` | 立即失败流，业务码 `chat.BUSY` |
| `SessionClosedError` | 立即失败流，业务码 `chat.CLOSED` |

业务码走失败流而不是 throw：Router 会把 handler 异常包成通用 `RPC_HANDLER_ERROR`，
UI 将丢失可分支的错误语义。

## D7. 测试策略

- `SessionHost` 用假会话工厂 + 假存储/配置/项目来源，覆盖：scope 快照、工作目录缺省、
  配置变更不重建、连续两轮复用、确认 true/false、未知/重复决议、abort 收口、
  强制 return、close 幂等、未初始化报错、创建失败重试；
- `ChatServiceImpl` 用假宿主 + `vi.hoisted` 假 `createRpcStream`，覆盖：事件转发、
  终局映射、busy/closed 业务码、取消钩子、confirmTool、getSession；
- `registerServices` 改为走真实内核预热（不触网），验证组合根可启动。
