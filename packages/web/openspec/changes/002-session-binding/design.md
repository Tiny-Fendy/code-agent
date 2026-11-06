# 会话标识绑定（Session Binding） — 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) W1–W6。
> 后端契约：contracts `001-session-types`；宿主实现：electron-main `004-session-host`。

## D1. 模块划分

```text
packages/web/src/
  application/
    ChatSessionService.ts     # ChatGateway 端口增加 getSession；构造时后台绑定
    createChatSession.ts      # 装配：rpc.chat.getSession → gateway.getSession
  domain/conversation/
    Conversation.ts           # 私有 sessionId + getter + bindSessionId
  infrastructure/bridge/
    mock.ts                   # chat.getSession 假实现（mock-session-1 + DEMO_ROOT）
```

依赖方向：`Conversation` 只接受字符串 id，不认识 RPC；`ChatSessionService` 是唯一
把网关返回值写入领域对象的入口。

## D2. 端口扩展

```ts
export interface ChatGateway {
  send(...): ...;
  confirmTool(...): ...;
  getSession(): Promise<SessionInfo>;   // 新增
}
```

装配层保持"一方法一映射"，不把 `rpc` 客户端直接暴露给应用层，避免领域层被 RPC 类型污染。

## D3. 异步绑定

```ts
constructor(gateway: ChatGateway) {
  this.gateway = gateway;
  void gateway.getSession()
    .then((info) => this.conversation.bindSessionId(info.sessionId))
    .catch((err) => console.error('getSession 失败', err));
}
```

- **不在构造函数 await**：`ChatSessionService` 在模块装配时同步实例化，改成异步工厂会波及
  所有调用点；
- 绑定失败不抛出：会话标识缺失只影响对账与展示，不应阻断聊天主链路；
- 后台任务用 `void` 显式标注"故意不等待"，并由 `catch` 兜住，避免 unhandled rejection。

## D4. 领域约束

```ts
bindSessionId(sessionId: string): void {
  if (this.turns.length > 0 || this.sessionId === sessionId) return;
  this.sessionId = sessionId;
  this.emit();
}
```

两条拒绝条件各有原因：

- `turns.length > 0`：轮次已开始后再换 id 会让 UI 消息与后端会话错配，宁可保留旧值；
- 相同值：避免无意义的 `emit` 引发多余重渲染。

`sessionId` 从公开可写字段改为私有字段 + getter，保证只有 `bindSessionId` 能改。

## D5. Mock 支持

浏览器开发态没有真实主进程，`mock.ts` 的 `chat.getSession` 返回固定
`{ sessionId: 'mock-session-1', status: 'idle', scope: { workspace: DEMO_ROOT, configSnapshot: {} } }`，
使 UI 在 mock 下也走同一条绑定路径，避免"只有真机才暴露的 bug"。

## D6. 测试策略

- `ChatSessionService.test.ts`：网关增加 `getSession` 桩；新增"启动时读取主进程会话信息"用例；
- `Conversation.test.ts`：新增"首轮前可绑定真实 sessionId、轮次开始后拒绝变更"用例；
- 既有用例只补 mock 端口，不改断言语义。
