# 会话类型与 getSession 契约 — 任务拆解 (tasks.md)

> 需求见 [spec.md](./spec.md)，决策见 [design.md](./design.md)。
> 本变更只涉及 `packages/contracts`；内核与宿主实现见各自的 changes。

## T1. 会话类型

**文件**
- 新增 `src/session/index.ts`
- 修改 `src/index.ts`（导出）

**内容**
- `SessionId` / `TurnId` / `SessionStatus` / `TurnOutcome`
- `SessionEvent = AgentEvent & { sessionId; turnId }`
- `SessionScope` / `SessionInfo`

**验收**
- `pnpm -F @code-agent/contracts typecheck` 通过
- 不引入运行时依赖，不 re-export RPC 协议类型

## T2. ChatService 暴露会话信息

**文件**
- 修改 `src/rpc/contract.ts`

**内容**
- `ChatService.getSession(): Promise<SessionInfo>`

**验收**
- 契约类型可被 electron-main 实现、被 web 客户端调用
- `send` 既有签名与事件时序不变

## T3. 验证

- [x] contracts build + typecheck 通过
- [x] 下游 agent-core / electron-main / web typecheck 通过（消费方在各自变更中完成）

## 关联变更

- 内核与 Agent 扩展：[agent-core 011-session-kernel](../../../../agent-core/openspec/changes/011-session-kernel/)
- 宿主接入：[electron-main 004-session-host](../../../../electron-main/openspec/changes/004-session-host/)
- UI 绑定：[web 002-session-binding](../../../../web/openspec/changes/002-session-binding/)
