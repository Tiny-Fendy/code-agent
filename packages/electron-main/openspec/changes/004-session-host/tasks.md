# 会话宿主接入（SessionHost） — 任务拆解 (tasks.md)

> 需求见 [spec.md](./spec.md)，决策见 [design.md](./design.md)。
> 前置：contracts `001-session-types`、agent-core `011-session-kernel`。

## T1. SessionHost

**文件**
- 新增 `src/rpc/services/SessionHost.ts`（取代 `ChatSession.ts`）

**内容**
- `SessionHostDeps`：`config` / `project` / `logger` / `store?` / `createSession?`
- `init()` 预热、`send()` 同步取会话、`confirm()` / `abort()` / `close()` / `getSessionInfo()`
- scope 快照（不含 apiKey）、确认待决表（`sessionId:turnId:toolCallId`）、取消收口

**验收**
- 配置/路径变更不重建会话
- 未初始化时同步抛错，创建失败可重试

## T2. ChatServiceImpl

**文件**
- 修改 `src/rpc/services/ChatServiceImpl.ts`

**内容**
- 构造改为注入 `SessionHost`
- `send`：bridge 事件流，`failed → llmFailed`、`interrupted → aborted`
- 忙锁 / 关闭映射为 `chat.BUSY` / `chat.CLOSED` 失败流
- `onAbort → host.abort()`；`confirmTool` 转发；新增 `getSession`

**验收**
- 事件与终局透传正确，业务码可被 UI 分支

## T3. 组合根

**文件**
- 修改 `src/rpc/services/index.ts`

**内容**
- 先 `configService.load()`，再构造 `SessionHost` 并 `await init()`，最后注册三个服务

**验收**
- 启动即可 `getSession`，无需等待首条消息

## T4. 删除旧实现

**文件**
- 删除 `src/rpc/services/ChatSession.ts`
- 删除 `test/rpc/services/ChatSession.test.ts`

**说明**
旧的"配置/路径变更重建"与"dirty 重建"语义已被 scope 固定与内核中断回填取代，
不是覆盖遗漏。

## T5. 测试

**文件**
- 新增 `test/rpc/services/SessionHost.test.ts`
- 重写 `test/rpc/services/ChatServiceImpl.test.ts`
- 修改 `test/rpc/services/registerServices.test.ts`（移除旧 Agent mock）

**验收**
- `pnpm -F @code-agent/electron-main test` 全绿

## T6. 验证

- [x] `pnpm -F @code-agent/contracts build && pnpm -F @code-agent/agent-core build`
- [x] `pnpm typecheck` 通过
- [x] electron-main 测试 72 通过

## 关联变更

- 契约：[contracts 001-session-types](../../../../contracts/openspec/changes/001-session-types/)
- 内核：[agent-core 011-session-kernel](../../../../agent-core/openspec/changes/011-session-kernel/)
- UI 绑定：[web 002-session-binding](../../../../web/openspec/changes/002-session-binding/)
