# 会话标识绑定（Session Binding） — 需求规格 (spec.md)

> 拆分自 agent-core `011-session-kernel`（全局 T6 的 web 部分 / F24）。
> 状态：**已完成**
> 设计方案见 [design.md](./design.md)，任务拆解见 [tasks.md](./tasks.md)。

## 1. 背景

第一期 web 侧 `Conversation.id` 恒为 `'default'`：

- 同一次运行内所有会话无法区分；
- 日志、事件与未来历史列表无法按真实会话关联；
- 后端已有 `sessionId`，UI 侧完全不可见。

## 2. 范围

只改 `packages/web`：

1. `ChatGateway` 增加 `getSession`；
2. `ChatSessionService` 启动时读取会话信息；
3. `Conversation` 支持首轮前绑定真实 `sessionId`；
4. mock bridge 提供 `chat.getSession`。

不在本包实现会话状态机、持久化或历史列表。

## 3. 功能需求

| ID | 需求 |
|----|------|
| W1 | `ChatGateway` 增加 `getSession(): Promise<SessionInfo>`，由装配层映射到 `rpc.chat.getSession` |
| W2 | `ChatSessionService` 构造后在后台读取会话信息，成功后绑定到 `Conversation` |
| W3 | `Conversation` 暴露真实 `sessionId`；仅在**首轮开始前**允许绑定，重复绑定同一值幂等 |
| W4 | 绑定成功后通知订阅者（`emit`），UI 可感知会话切换 |
| W5 | 读取失败只记日志，不阻塞既有聊天流程；必要时保留占位 id |
| W6 | mock bridge 支持 `chat.getSession`，保证浏览器开发态可用 |

## 4. 非功能需求

- N1：读取会话信息不阻塞构造与首屏渲染（异步后台）；
- N2：不改变既有消息流时序与 `send` 调用方式；
- N3：既有 web 测试更新后全绿。

## 5. 安全约束

- UI 只消费 `SessionInfo` 的非敏感字段；`scope` 不渲染、不写日志详情；
- 不把 `sessionId` 当作权限凭证，仅作标识与对账使用。

## 6. 验收清单

- [x] 启动后 `Conversation.id` 为后端返回的 `sessionId`
- [x] 首轮开始后拒绝变更 id
- [x] `getSession` 失败不影响发送消息
- [x] mock 模式下 UI 正常启动
- [x] web 测试全绿（70）
