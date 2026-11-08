# @code-agent/contracts

> 跨包共享的「发布语言」— 类型与常量（RPC 协议机制在 `@code-agent/rpc`）

## 职责

- 定义跨包共享的 TypeScript 类型（服务契约、Agent 事件、工具契约、数据模型）
- 存放全局常量（应用名、默认配置）
- 定义宿主需实现、跨包注入的**能力接口**（Logger、用户输入回调）
- 不包含行为、不变量与业务逻辑——领域层在各消费包内

## 目录结构

按领域切分，目录间依赖方向严格单向：

```
src/
├── index.ts              # 桶导出（唯一的对外入口）
├── capabilities/         # 运行时能力（叶子）：LogLevel / Logger / UserInputCallback
├── tools/                # 工具契约：ToolCall / ToolDefinition / ToolResult / ToolContext
├── agent-events/         # Agent 过程事件与终局：ChatMessage / AgentEvent / SendResult / AgentOptions
├── app-config/           # 可序列化配置：AppConfig / TestConnResult / ConfigStatus
├── session/              # 会话历史数据：SessionSummary / SessionTranscript / RecoveryFailure
├── file/                 # 文件树数据：FileNode
├── rpc/                  # 跨进程服务契约：ServiceDef / 服务接口 / MainServices
└── constants/            # 全局常量：APP_NAME / DEFAULT_CONFIG
```

依赖方向（`index.ts` 头部注释为准）：

```
capabilities（叶子） ← tools ← agent-events ← rpc
app-config / session / file / constants  为独立叶子
```

## 核心类型

### 运行时能力（capabilities/）

- `LogLevel` / `Logger` — 诊断日志接口（实现方必须自行消化异常，不向调用方抛出）
- `UserInputRequest` / `UserInputResponse` / `UserInputCallback` — `ask_user` 工具的宿主交互契约

### 工具契约（tools/）

- `ToolCall` — 工具调用（id / name / arguments）
- `ToolDefinition` — 传给 LLM 的工具 schema
- `ToolResult` — 工具执行结果（success / content）
- `ToolContext` — 工具执行上下文（projectPath 等）

### Agent 事件（agent-events/）

- `ChatRole` / `ChatMessage` — 对话消息模型
- `AgentEventType` / `AgentEvent` — 7 种过程事件（可辨识联合，UI 侧可精确类型收窄）
- `SendResult` — 生成器返回值，穷尽 5 个终局：`completed` / `finished` / `llmFailed` / `maxSteps` / `aborted`
- `ToolConfirmCallback` / `AgentOptions` — 宿主注入的确认、用户输入与日志能力

### 可序列化数据

- `AppConfig` / `TestConnResult` / `ApiKeyStorage` / `ConfigStatus`（app-config/）— 应用配置、连接测试结果与 apiKey 存储状态
- `SessionSummary` / `SessionTranscript` / `RecoveryFailure`（session/）— 历史会话摘要、只读流水与启动恢复失败信息
- `FileNode`（file/）— 文件树节点

### RPC 服务契约（rpc/contract.ts）

- `ServiceDef<N>` — 服务基础接口，显式声明注册名 `serviceName`
- `ServiceNameMismatch<S>` — 键与 `serviceName` 不一致时的编译期错误提示
- `ConfigService` / `ChatService` / `FileService` — 三个服务契约
- `ChatService` 的历史方法：`listSessions`（结果携带 `recoveryFailure`）/ `getTranscript` / `createSession`
- `MainServices` — 聚合根，客户端与服务端注册的共同类型依据
- 编译期断言 `_assertServiceNames`：`MainServices` 键与各服务 `serviceName` 漂移即报错

协议机制类型（通道常量 / 信封 / 流帧 / `RpcStream` / `Transport` / `RpcError`）由
`@code-agent/rpc` 的 `protocol` 子路径提供，**本包不 re-export**。契约只 `import type` 引用 `RpcStream`。

### 常量（constants/）

- `APP_NAME`、`DEFAULT_CONFIG`（api.baseUrl / apiKey / model / temperature / maxTokens）

## 开发约定

1. **只放类型和纯函数**：不放业务逻辑，不产生副作用；唯一的运行时值是常量和编译期断言
2. **修改需谨慎**：contracts 的变更会影响所有依赖包，改类型前先想清楚
3. **保持轻量**：不引入重型依赖；仅对 `@code-agent/rpc` 做类型引用
4. **序列化约束**：跨进程契约的参数与返回值只能是可结构化克隆类型（plain object / 基础类型），不允许函数、class 实例
5. **构建产物**：使用 tsc 编译到 `dist/`，其他包通过 dist 引用
6. **测试边界**：本包以类型声明为主，没有单测目录；类型漂移由包内编译期断言 + 各消费包的 `typecheck` 共同兜住
7. **文档分层**：`openspec/changes/` 放单次需求文档；`openspec/systems/` 放核心子系统的方案设计文档（RPC 协议与契约，当前为索引待记录）——规范见根 Agent.md

## 构建

```bash
pnpm --filter @code-agent/contracts build
```

监听模式（开发时用）：

```bash
pnpm --filter @code-agent/contracts dev
```
