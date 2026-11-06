# 会话标识绑定（Session Binding） — 任务拆解 (tasks.md)

> 需求见 [spec.md](./spec.md)，决策见 [design.md](./design.md)。
> 前置：contracts `001-session-types`、electron-main `004-session-host`（提供 `chat.getSession`）。

## T1. 应用层端口

**文件**
- 修改 `src/application/ChatSessionService.ts`（`ChatGateway.getSession`、构造时后台绑定）
- 修改 `src/application/createChatSession.ts`（装配 `rpc.chat.getSession`）

**验收**
- 启动后自动读取会话信息
- 读取失败不影响发送

## T2. 领域对象

**文件**
- 修改 `src/domain/conversation/Conversation.ts`

**内容**
- `id` 改为私有 `sessionId` + getter
- 新增 `bindSessionId`：首轮前生效、同值幂等、变更后 `emit`

**验收**
- 轮次开始后拒绝变更
- 绑定成功后订阅者收到通知

## T3. Mock 与测试

**文件**
- 修改 `src/infrastructure/bridge/mock.ts`
- 修改 `src/application/ChatSessionService.test.ts`
- 修改 `src/domain/conversation/Conversation.test.ts`

**验收**
- `pnpm -F @code-agent/web test` 全绿（70）

## T4. 验证

- [x] `pnpm typecheck` 通过
- [x] mock 模式下 UI 可正常启动

## 关联变更

- 契约：[contracts 001-session-types](../../../../contracts/openspec/changes/001-session-types/)
- 内核：[agent-core 011-session-kernel](../../../../agent-core/openspec/changes/011-session-kernel/)
- 宿主：[electron-main 004-session-host](../../../../electron-main/openspec/changes/004-session-host/)
