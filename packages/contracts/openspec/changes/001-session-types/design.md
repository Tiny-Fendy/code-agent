# 会话类型与 getSession 契约 — 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) C1–C7。
> 概念定义：[agent-core session.md](../../../../agent-core/openspec/systems/session.md)。

## D1. 模块位置

```text
packages/contracts/src/session/
  index.ts          # SessionId / TurnId / SessionStatus / SessionEvent / TurnOutcome
                    # SessionScope / SessionInfo
packages/contracts/src/rpc/
  contract.ts       # ChatService.getSession
packages/contracts/src/index.ts   # 统一对外导出
```

依赖方向：`contracts ← agent-core / electron-main / web`。本包不知道内核如何实现，
也不依赖任何其它业务包。

## D2. 类型定义

```ts
export type SessionId = string;
export type TurnId = string;

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_confirm'
  | 'aborting'
  | 'closed';

export type TurnOutcome = SendResult;

export type SessionEvent = AgentEvent & {
  sessionId: SessionId;
  turnId: TurnId;
};

export interface SessionScope {
  workspace: string;
  configSnapshot: Record<string, unknown>;
}

export interface SessionInfo {
  sessionId: SessionId;
  status: SessionStatus;
  scope: SessionScope;
}
```

- `SessionId` / `TurnId` 用字符串别名而非 branded type：二者会进入日志、RPC 载荷与未来的
  存储路径，branded 会逼迫每个边界做断言，收益低于噪声。
- `SessionEvent` 用交叉类型而非改 `AgentEvent`：Agent 不需要知道会话，宿主与 UI 能拿到
  盖戳字段，既有事件消费方零改动。
- `TurnOutcome` 直接复用 `SendResult`：会话终局与引擎终局是同一组语义，另立枚举会产生两套映射。

## D3. 契约扩展

```ts
export interface ChatService {
  // 既有
  send(...): ...;
  confirmTool(toolCallId: string, approved: boolean): Promise<void>;
  // 新增
  getSession(): Promise<SessionInfo>;
}
```

选择独立查询方法而非让 `send` 首帧携带，理由：

- 挂载时就要拿到 `sessionId`（消息列表、日志关联），不必等到用户发第一条消息；
- 不改变既有流式事件时序，避免 UI 消费方为"首帧可能是会话信息"写分支。

## D4. 安全考量

`SessionInfo` 会被送到渲染层，因此只暴露 `sessionId` / `status` / `scope`：
不含 apiKey、不含完整 Turn 流水。`configSnapshot` 由宿主按白名单字段构造（model / baseUrl /
temperature / maxTokens），属于"可展示的配置摘要"而非配置本体。
