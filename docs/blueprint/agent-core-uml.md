# agent-core 结构 UML

> 本文是 `@code-agent/agent-core` 的**代码结构视图**，与 `openspec/systems/` 的特性设计文档互补：
> systems 讲"为什么这么设计"，本文讲"代码里长什么样、谁依赖谁"。
> 随代码演进同步更新；图全部使用 Mermaid，GitHub / VS Code 可直接渲染。

## 0. 阅读顺序

| 图 | 回答的问题 |
|----|-----------|
| §1 模块分层 | 包内有哪些层，依赖朝哪个方向走 |
| §2 Agent 编排层 | Agent 如何把循环拆成四个协作者 |
| §3 LLM 接入层 | Provider / 请求句柄 / 累积器 / Mock 的关系 |
| §4 工具系统 | Tool 契约、BaseTool 泛化、9 个内置工具 |
| §5 会话与持久化 | Session 与 Agent 的分工、Store 端口 |
| §6 数据契约 | 事件、终局、消息、工具结果的结构 |
| §7 时序 | 一次 run 的完整调用链 |
| §8 时序 | 工具确认与中断收口 |
| §9 时序 | 上下文压缩 |
| §10 状态机 | Session 五态迁移 |
| §11 时序图 | 宿主侧端到端：UI → RPC → Session → Agent → 回传渲染 |

---

## 1. 模块分层与依赖方向

依赖**单向向下**：上层知道下层，下层不知道上层。

```mermaid
flowchart TB
  subgraph HOST["宿主层（包外：electron-main / CLI）"]
    RPCS["ChatService / RPC"]
  end

  subgraph SESSION["会话层 session/"]
    SESS["Session"]
    PORTS["SessionPorts / SessionStore（端口）"]
    MEM["InMemorySessionStore"]
  end

  subgraph AGENT["编排层 agent/"]
    A["Agent"]
    LOOP["ReActLoop"]
    CALLER["LLMCaller"]
    TOOLS_O["ToolOrchestrator"]
    CMP["Compactor"]
    EV["AgentEvents / ToolEventBuilder"]
  end

  subgraph DOMAIN["领域层"]
    CTX["context/ContextManager"]
    TM["tools/ToolManager"]
    TOOLBASE["tools/BaseTool + 9 个内置工具"]
    PROV["llm/LLMProvider + 实现"]
    SESS_T["session/types"]
  end

  subgraph CAP["能力与支撑"]
    CAPS["capabilities/（Logger / UserInput）"]
    LG["logging/（ConsoleLogger / NullLogger）"]
    ERR["errors/（ErrorKind / codes）"]
    SUP["tools/support/（PathGuard / FsService / GitIgnore / abort）"]
  end

  RPCS --> SESS
  SESS --> A
  SESS --> PORTS
  MEM -.实现.-> PORTS
  A --> LOOP
  LOOP --> CALLER
  LOOP --> TOOLS_O
  LOOP --> CMP
  CALLER --> PROV
  CALLER --> TM
  TOOLS_O --> TM
  CMP --> PROV
  LOOP --> CTX
  TM --> TOOLBASE
  TOOLBASE --> SUP
  A -.日志.-> CAPS
  SESS -.日志.-> CAPS
```

要点：

- `agent/` 只对外暴露 `Agent`；`ReActLoop`、`LLMCaller`、`ToolOrchestrator`、`Compactor` 是内部协作者，不进公共 API。
- `llm/`、`tools/`、`context/`、`session/` 互不横向依赖，全部通过 `capabilities/` 与 `errors/` 取公共词汇。
- `types.ts` 是内核词汇统一出口（纯 re-export），`contracts` 再从它转发给宿主。

---

## 2. Agent 编排层类图

`Agent` 不再亲自写循环，只做**装配 + run 生命周期 + 取消源**；循环体拆成四个单一职责协作者，每个都通过 `*Deps` 接口注入依赖（构造期闭包持有 `Agent` 的私有状态）。

```mermaid
classDiagram
  direction TB

  class Agent {
    -config: AgentConfig
    -llm: LLMProvider
    -toolManager: ToolManager
    -contextManager: ContextManager
    -toolContext: ToolContext
    -maxSteps: number
    -aborted: boolean
    -abortController: AbortController
    -currentRequest: LLMRequest
    -logger: Logger
    -loop: ReActLoop
    +run(userMessage: string) AsyncGenerator
    +abort() void
    +getHistory() ChatMessage[]
    +clearHistory() void
  }

  class ReActLoop {
    -deps: ReActLoopDeps
    +run(userMessage: string) AsyncGenerator
    -finalizeInterrupted(call: LLMCallResult, step: number) AsyncGenerator
  }

  class ReActLoopDeps {
    <<interface>>
    +contextManager: ContextManager
    +caller: LLMCaller
    +tools: ToolOrchestrator
    +compactor: Compactor
    +maxSteps: number
    +isAborted() boolean
  }

  class LLMCaller {
    -deps: LLMCallerDeps
    +call(step: number) AsyncGenerator
    -attempt(step: number, attemptIndex: number) AsyncGenerator
    -planRetry(kind, info, attempts, contextRetried, singleRetried) RetryPlan
    -backoffMs(attempt: number) number
  }

  class LLMCallerDeps {
    <<interface>>
    +getProvider() LLMProvider
    +getConfig() AgentConfig
    +contextManager: ContextManager
    +toolManager: ToolManager
    +logger: Logger
    +isAborted() boolean
    +getSignal() AbortSignal
    +setCurrentRequest(request: LLMRequest) void
    +forceCompact() AsyncGenerator
    +retry: RetryHooks
  }

  class ToolOrchestrator {
    -deps: ToolOrchestratorDeps
    +execute(toolCall: ToolCall, step: number, answered: Set) AsyncGenerator
    +backfillAborted(toolCalls: ToolCall[], answered: Set) AsyncGenerator
  }

  class ToolOrchestratorDeps {
    <<interface>>
    +toolManager: ToolManager
    +contextManager: ContextManager
    +logger: Logger
    +isAborted() boolean
    +getSignal() AbortSignal
    +onConfirm: ToolConfirmCallback
    +getToolContext() ToolContext
  }

  class Compactor {
    -deps: CompactorDeps
    +maybeCompact() AsyncGenerator
    +forceCompact() AsyncGenerator
    -compact(force: boolean) AsyncGenerator
  }

  class CompactorDeps {
    <<interface>>
    +getProvider() LLMProvider
    +getConfig() AgentConfig
    +contextManager: ContextManager
    +logger: Logger
    +isAborted() boolean
    +setCurrentRequest(request: LLMRequest) void
    +onSummary(summary: string) void
  }

  class AgentEvents {
    <<utility>>
    +textDelta(delta, coords)$ AgentEvent
    +toolCallDelta(toolCalls, coords)$ AgentEvent
    +messageComplete(message, coords)$ AgentEvent
    +contextCompact(before, after)$ AgentEvent
    +llmRetry(data)$ AgentEvent
  }

  class ToolEventBuilder {
    -toolCall: ToolCall
    +confirm() AgentEvent
    +start() AgentEvent
    +result(toolResult: ToolResult) AgentEvent
  }

  Agent *-- ReActLoop
  Agent *-- ToolManager
  Agent *-- ContextManager
  Agent *-- LLMProvider
  ReActLoop *-- ReActLoopDeps
  LLMCaller *-- LLMCallerDeps
  ToolOrchestrator *-- ToolOrchestratorDeps
  Compactor *-- CompactorDeps

  ReActLoop --> LLMCaller
  ReActLoop --> ToolOrchestrator
  ReActLoop --> Compactor
  ReActLoop --> ContextManager
  ReActLoop ..> AgentEvents
  LLMCaller ..> LLMProvider
  LLMCaller ..> ToolManager
  LLMCaller ..> ContextManager
  ToolOrchestrator ..> ToolManager
  ToolOrchestrator ..> ContextManager
  ToolOrchestrator ..> ToolEventBuilder
  Compactor ..> LLMProvider
  Compactor ..> ContextManager
```

### 各协作者职责

| 协作者 | 只做一件事 | 明确不做 |
|--------|-----------|---------|
| `ReActLoop` | 步进编排：中断检查 → 压缩检查 → 思考 → 工具 → 再思考 | 不持有 run 生命周期，不发请求，不碰工具实现 |
| `LLMCaller` | 一次思考阶段的流式往返 + 九类错误重试 + 退避 | 不决定任务终局，不写事件文案 |
| `ToolOrchestrator` | 单个工具的全生命周期：确认→开始→执行→结果→回灌→finish 检测；中断补齐 | 不实现工具，不做重试 |
| `Compactor` | 阈值判断、摘要请求、防抖判断、应用压缩 | 不改消息结构细节（交给 ContextManager） |
| `Agent` | 构造装配、run 级取消源、`abort()`、历史访问、终局日志 | 不写循环体、不拼事件、不判断重试 |

### `Agent.run()` 的取消源

```
run() 入口
  ├─ new AbortController() → this.abortController
  ├─ toolContext.signal = controller.signal     ← 门控等待与工具共用
  └─ aborted = false

abort()
  ├─ aborted = true                              ← 检查点位
  ├─ abortController.abort()                     ← 唤醒确认 / ask_user / 退避 sleep
  └─ currentRequest.abort()                      ← 断在途 LLM 流

run() finally
  ├─ abortController = null                      ← 防止跨 run 残留
  └─ toolContext.signal = undefined
```

---

## 3. LLM 接入层类图

```mermaid
classDiagram
  direction TB

  class LLMProvider {
    <<abstract>>
    #apiKey: string
    #baseUrl: string
    +chat(params: ChatCompletionParams) LLMRequest
  }

  class LLMRequest {
    <<interface>>
    +events: AsyncGenerator
    +abort() void
  }

  class ChatCompletionParams {
    <<interface>>
    +model: string
    +messages: ChatMessage[]
    +tools: ToolDefinition[]
    +temperature: number
    +maxTokens: number
  }

  class LLMEvent {
    <<interface>>
    +type: LLMEventType
    +data: any
  }

  class LLMEventType {
    <<enumeration>>
    TextDelta
    ToolCallDelta
    MessageComplete
    Error
  }

  class OpenAICompatibleProvider {
    +chat(params: ChatCompletionParams) LLMRequest
  }

  class OpenAIAccumulator {
    -content: string
    -toolCalls: Map
    +pushContent(delta: string) string
    +pushToolCalls(deltas: OpenAIStreamToolCall[]) PartialToolCall[]
    +hasContent() boolean
    +buildMessage() ChatMessage
    -buildPartialToolCalls() PartialToolCall[]
  }

  class MockProvider {
    -script: MockScenarioTurn[]
    -cursor: number
    +chat(params: ChatCompletionParams) LLMRequest
    -resolveTurn() MockTurn
    -materialize(turn: MockTurn) AsyncGenerator
  }

  class SSEClient {
    <<external>>
    +on(event, handler) void
    +start() void
    +abort() void
  }

  class classifySSEError {
    <<function>>
    +classifySSEError(err: SSEClientError)$ LLMErrorData
  }

  LLMProvider <|-- OpenAICompatibleProvider
  LLMProvider <|-- MockProvider
  LLMProvider ..> LLMRequest : creates
  LLMRequest *-- LLMEvent
  LLMEvent --> LLMEventType
  ChatCompletionParams ..> ChatMessage
  ChatCompletionParams ..> ToolDefinition
  OpenAICompatibleProvider *-- OpenAIAccumulator
  OpenAICompatibleProvider ..> SSEClient
  OpenAICompatibleProvider ..> classifySSEError
```

### 三层拆分

| 层 | 承担 | 代码位置 |
|----|------|---------|
| 协议/网络 | 建连、SSE 解析、超时、abort | `fetch-sse-client`（独立包） |
| 业务累积 | 拼接 delta、组装 tool_calls、构造完整消息 | `OpenAIAccumulator` |
| 编排 | 组装请求体、桥接事件 API 到 AsyncGenerator、错误分类 | `OpenAICompatibleProvider.chat()` |

关键点：

- `chat()` **同步返回** `LLMRequest`，取消能力随句柄交付，Provider 外部不再需要 AbortController。
- `Provider ↔ Request` 是 1:N（每次调用一个新句柄）；`Agent ↔ 在途 Request` 是 1:0..1（`currentRequest` 单槽）。
- `MockProvider` 与真实 Provider 平级：`chat()` 入口处由 `mockEnabled()` 分流，Agent 与宿主零感知。
- `LLMEventType.Error` 不向外 yield，作为 `LLMCallResult.error` 返回，由 `LLMCaller` 做九分类重试。

---

## 4. 工具系统类图

```mermaid
classDiagram
  direction TB

  class Tool {
    <<interface>>
    +name: string
    +description: string
    +parameters: TSchema
    +requiresConfirmation: boolean
    +readOnly: boolean
    +destructive: boolean
    +network: boolean
    +paramPatterns: string[]
    +abortMode: race_or_self
    +maxResultSizeChars: number
    +truncate: head_or_tail
    +execute(params, context) Promise
    +toDefinition() ToolDefinition
  }

  class BaseTool {
    <<abstract>>
    #validator: Validator
    +execute(raw, context) Promise
    #run(params, context)* Promise
    +toDefinition() ToolDefinition
    #success(content) ToolResult
    #error(message) ToolResult
  }

  class ToolManager {
    -tools: Map
    -whitelist: Set
    -logger: Logger
    -createBuiltinTools(projectPath) Tool[]
    +register(tool: Tool) void
    +registerAll(tools: Tool[]) void
    +getDefinitions() ToolDefinition[]
    +get(name: string) Tool
    +getToolNames() string[]
    +getWhitelist(mode: ToolMode) string[]
    +setToolWhitelist(names: Iterable) void
    +isToolAllowed(name: string) boolean
    +execute(toolName, params, context) Promise
    -clampResult(toolName, result) ToolResult
    +requiresConfirmation(toolName: string) boolean
  }

  class ListDirTool
  class ReadFileTool
  class SearchByRegexTool
  class WriteFileTool
  class EditFileTool
  class RunCommandTool
  class FinishTool
  class AskUserTool
  class WebFetchTool

  class PathGuard {
    +resolveAndValidate(input: string) Promise
  }
  class PathGuardError
  class FsService
  class GitIgnoreFilter
  class raceAbort {
    <<function>>
    +raceAbort(promise, signal)$ Promise
  }

  Tool <|.. BaseTool
  BaseTool <|-- ListDirTool
  BaseTool <|-- ReadFileTool
  BaseTool <|-- SearchByRegexTool
  BaseTool <|-- WriteFileTool
  BaseTool <|-- EditFileTool
  BaseTool <|-- RunCommandTool
  BaseTool <|-- FinishTool
  BaseTool <|-- AskUserTool
  BaseTool <|-- WebFetchTool

  ToolManager o-- Tool
  ListDirTool ..> PathGuard
  ReadFileTool ..> PathGuard
  ReadFileTool ..> FsService
  SearchByRegexTool ..> PathGuard
  SearchByRegexTool ..> GitIgnoreFilter
  WriteFileTool ..> PathGuard
  EditFileTool ..> PathGuard
  RunCommandTool ..> PathGuard
  AskUserTool ..> raceAbort
  WebFetchTool ..> raceAbort
```

### 参数契约

```
TypeBox schema（唯一事实来源）
   ├─→ 发给 LLM：toDefinition() 原样透传 JSON Schema
   ├─→ 编译期类型：run(params: Static<S>) 由同一泛型推导
   └─→ 运行时校验：BaseTool.execute → Schema.Compile → Check → Errors
```

子类**不得覆写 `execute`**，只实现 `protected abstract run`。

### 9 个内置工具及其元数据

| 工具 | 确认 | readOnly | destructive | network | abortMode | 结果预算 | 截断 |
|------|:---:|:---:|:---:|:---:|:---:|---:|:---:|
| `list_dir` | 否 | 是 | 否 | 否 | race | 100k | head |
| `read_file` | 否 | 是 | 否 | 否 | race | 100k | head |
| `search_by_regex` | 否 | 是 | 否 | 否 | race | 100k | head |
| `write_file` | **是** | 否 | 否 | 否 | race | 100k | head |
| `edit_file` | **是** | 否 | 否 | 否 | race | 100k | head |
| `run_command` | **是** | 否 | **是** | 否 | self | 10k | tail |
| `finish` | 否 | 是 | 否 | 否 | race | 100k | head |
| `ask_user` | 否 | 是 | 否 | 否 | self | 100k | head |
| `web_fetch` | **是** | 是 | 否 | **是** | self | 100k | head |

`abortMode` 语义：

- `race`：外层用取消信号与 `execute()` 竞速，中断即以通用文案收口
- `self`：工具自身监听 `ToolContext.signal` 并返回精确结果，外层不得覆盖

`readOnly` 同时被 `toolProfiles.generateToolWhitelist('plan')` 消费——plan 模式下写工具对模型不可见。

---

## 5. 会话与持久化类图

```mermaid
classDiagram
  direction TB

  class Session {
    -ports: SessionPorts
    -agent: Agent
    -meta: SessionMeta
    -status: SessionStatus
    -activeRun: ActiveRun
    -recording: boolean
    -recorded: ChatMessage[]
    +create(options)$ Session
    +load(sessionId, options)$ Session
    +getSessionInfo() SessionInfo
    +getHistory() ChatMessage[]
    +startRun(input: string) AsyncGenerator
    +abort() void
    +close() Promise
    -finishRun(...) Promise
    -handleConfirm(toolCall) Promise
    -handleMessage(message) void
    -handleSummary(text) void
    -transition(next: SessionStatus) void
    -persistStatus(status, at) Promise
  }

  class SessionLike {
    <<interface>>
    +id: SessionId
    +currentStatus: SessionStatus
    +getSessionInfo() SessionInfo
    +startRun(input) AsyncGenerator
    +abort() void
    +close() Promise
  }

  class SessionPorts {
    <<interface>>
    +store: SessionStore
    +confirm(req: ToolConfirmRequest) Promise
    +askUser: UserInputCallback
    +logger: Logger
    +clock: Clock
    +ids: IdFactory
  }

  class SessionStore {
    <<interface>>
    +create(meta) Promise
    +appendRunHeader(sessionId, header) Promise
    +finalizeRun(sessionId, record) Promise
    +appendSummary(sessionId, summary) Promise
    +updateStatus(sessionId, status, at) Promise
    +load(sessionId) Promise
    +list() Promise
  }

  class InMemorySessionStore {
    +create(meta) Promise
    +appendRunHeader(sessionId, header) Promise
    +finalizeRun(sessionId, record) Promise
    +appendSummary(sessionId, summary) Promise
    +updateStatus(sessionId, status, at) Promise
    +load(sessionId) Promise
    +list() Promise
    -materialize(header, entry) RunRecord
  }

  class Clock {
    <<interface>>
    +now() number
  }
  class IdFactory {
    <<interface>>
    +nextSessionId() SessionId
    +nextRunId() RunId
  }

  class SessionBusyError
  class SessionClosedError
  class SessionNotFoundError
  class SessionNotInitializedError

  SessionLike <|.. Session
  Session *-- SessionPorts
  Session *-- Agent
  SessionPorts o-- SessionStore
  SessionStore <|.. InMemorySessionStore
  SessionPorts --> Clock
  SessionPorts --> IdFactory
  Session ..> SessionBusyError
  Session ..> SessionClosedError
```

### Session 与 Agent 的分工

| 能力 | Session | Agent |
|------|---------|-------|
| 会话身份 / scope / 状态机 | ✅ | ❌ |
| 轮次记录（header / 终局 / 消息增量） | ✅ | ❌ |
| 持久化（Store 端口） | ✅ | ❌ |
| ReAct 循环 | ❌ | ✅ |
| 取消源（run 级 AbortController） | 转发 `abort()` | 持有 |
| 确认门控 | 提供 `confirm` 端口并维护状态 | 编排 race |
| 事件归属（sessionId / runId） | 出口处附加 | 不感知 |

`Session` 通过 `AgentOptions` 的四个回调接线：`onConfirm`、`onAskUser`、`onMessage`、`onSummary`——`Agent` 完全不知道会话存在。

### 恢复语义

```
load(sessionId)
  → store.load()
  → system prompt
  → 最后一条 SummaryRecord（若有）
  → coveredBeforeTurnIndex 之后的 Run 消息
  → 未终局 Run 标记 interrupted，不进入上下文
```

---

## 6. 核心数据契约

```mermaid
classDiagram
  direction LR

  class ChatMessage {
    +role: ChatRole
    +content: string
    +toolCalls: ToolCall[]
    +toolCallId: string
    +name: string
    +interrupted: boolean
  }

  class ToolCall {
    +id: string
    +name: string
    +arguments: Record
  }

  class ToolResult {
    +success: boolean
    +content: string
    +error: string
    +interrupted: boolean
  }

  class ToolContext {
    +projectPath: string
    +toolCallId: string
    +logger: Logger
    +requestUserInput: UserInputCallback
    +signal: AbortSignal
  }

  class AgentEvent {
    <<union>>
    text_delta
    tool_call_delta
    tool_call_start
    tool_call_confirm
    tool_call_result
    message_complete
    context_compact
    llm_retry
  }

  class SendResult {
    <<union>>
    completed
    finished
    llmFailed
    maxSteps
    aborted
  }

  class RunOutcome {
    <<union>>
    SendResult
    failed
    interrupted
  }

  class SessionEvent {
    <<intersection>>
    AgentEvent
    sessionId
    runId
  }

  class ErrorKind {
    <<union>>
    auth
    rate_limit
    server
    network
    bad_request
    context_limit
    stream_broken
    invalid_output
    aborted
  }

  ChatMessage --> ToolCall
  AgentEvent --> ChatMessage
  AgentEvent --> ToolResult
  SessionEvent ..> AgentEvent
  RunOutcome ..> SendResult
  SendResult ..> ErrorKind
```

### 终局五态

| 终局 | 触发 | 附加字段 |
|------|------|---------|
| `completed` | LLM 未调用工具，给出最终答案 | `steps` |
| `finished` | 调用了 `finish` 工具且成功 | `steps`、`summary` |
| `llmFailed` | 重试耗尽或不可重试错误 | `message`、`kind`、`retryable`、`attempts`、`hint` |
| `maxSteps` | 达到步数上限 | `steps` |
| `aborted` | `abort()` 中断 | — |

会话层额外两种（与引擎无关）：`failed`（内核异常）、`interrupted`（崩溃恢复发现的未完成轮次）。

### 九类错误与重试策略

| kind | 自动重试 | 退避 | 用户可手动重试 |
|------|:---:|------|:---:|
| `auth` | 0 | — | 否 |
| `bad_request` | 0 | — | 否 |
| `aborted` | 0 | — | 否 |
| `context_limit` | 1（先强制压缩） | 无 | 否 |
| `stream_broken` | 1 | 无 | 是 |
| `invalid_output` | 1 | 无 | 是 |
| `rate_limit` | 3 | 1s / 2s / 4s + 抖动 | 是 |
| `server` | 3 | 1s / 2s / 4s + 抖动 | 是 |
| `network` | 3 | 1s / 2s / 4s + 抖动 | 是 |

provider 标注 `retryable: false` 时，Agent 尊重其判断（如总时长超限）。

---

## 7. 时序图：一次 run 的完整链路

```mermaid
sequenceDiagram
  autonumber
  participant Host as 宿主（Session/RPC）
  participant Agent
  participant Loop as ReActLoop
  participant Cmp as Compactor
  participant Caller as LLMCaller
  participant Ctx as ContextManager
  participant TM as ToolManager
  participant Prov as LLMProvider
  participant Tools as ToolOrchestrator

  Host->>Agent: run(userMessage)
  Agent->>Agent: new AbortController / 注入 toolContext.signal
  Agent->>Loop: run(userMessage)
  Loop->>Ctx: addMessage(user)

  loop step = 1..maxSteps
    Loop->>Cmp: maybeCompact()
    Cmp->>Ctx: shouldCompact()
    alt 超过预算 80%
      Cmp->>Prov: chat(摘要请求，无 tools)
      Prov-->>Cmp: LLMRequest
      Cmp->>Ctx: compact(summary)
      Cmp-->>Loop: yield context_compact
    end

    Loop->>Caller: call(step)
    Caller->>Ctx: getMessages()
    Caller->>Caller: normalizeDanglingToolCalls（请求副本）
    Caller->>TM: getDefinitions()
    Caller->>Prov: chat(params)
    Prov-->>Caller: LLMRequest
    Caller->>Caller: for await events（含重试/退避）
    Caller-->>Loop: LLMCallResult

    Loop->>Ctx: addMessage(assistant)
    Loop-->>Host: yield message_complete

    alt 无 toolCalls
      Loop-->>Agent: return completed
    else 有 toolCalls
      Loop-->>Host: yield tool_call_start
      Loop->>Tools: execute(toolCall, step, answered)
      Tools->>TM: requiresConfirmation / execute
      TM-->>Tools: ToolResult
      Tools->>Ctx: addMessage(tool)
      Tools-->>Host: yield tool_call_result
      Tools-->>Loop: finished 或 null
    end
  end

  Loop-->>Agent: return SendResult
  Agent->>Agent: finally 回收 abortController
  Agent-->>Host: 终局结果
```

---

## 8. 时序图：工具确认与中断收口

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant Host as 宿主（Session）
  participant Agent
  participant Tools as ToolOrchestrator
  participant TM as ToolManager
  participant Ctx as ContextManager

  Host->>Tools: execute(toolCall, step, answered)
  Tools->>TM: requiresConfirmation(name) → true
  Tools-->>Host: yield tool_call_confirm
  Tools->>Host: onConfirm(toolCall)
  Note over Tools,Host: raceAbort(onConfirm, run 级 signal)

  alt 用户放行
    Host-->>Tools: true
    Tools-->>Host: yield tool_call_start
    Tools->>TM: execute(name, args, context)
    TM-->>Tools: ToolResult
    Tools->>Ctx: addMessage(role=tool)
    Tools->>Tools: answered.add(toolCall.id)
    Tools-->>Host: yield tool_call_result
  else 用户拒绝
    Host-->>Tools: false
    Tools->>Ctx: addMessage("用户拒绝了本次工具调用")
    Tools->>Tools: answered.add(toolCall.id)
    Tools-->>Host: yield tool_call_result(denied)
  else 用户点击停止
    U->>Host: 停止
    Host->>Agent: abort()
    Agent->>Agent: aborted=true
    Agent->>Agent: abortController.abort()
    Agent->>Agent: currentRequest.abort()
    Note over Tools: race 返回 ABORTED，立刻收口，不等回调
    Tools-->>Tools: return null（未执行）
    Note over Agent,Tools: 迟到决议被丢弃，不触发执行
  end

  Note over Agent,Ctx: 中断后仍要保证历史合法
  Agent->>Tools: backfillAborted(toolCalls, answered)
  Tools->>Ctx: 为未回灌的 toolCall 补"任务已中断，工具未执行"
  Agent-->>Host: return aborted
```

### 中断语义三分

| 场景 | 回灌文案 | 是否触发下一轮思考 |
|------|---------|:---:|
| 用户拒绝 | `用户拒绝了本次工具调用` | 是（模型应调整策略） |
| 等待中被中断 | `任务已中断，工具未执行` | 否（任务已终止） |
| 执行中被中断 | `工具执行被中断（可能已产生副作用）` | 否 |

第三条用于 `raceAbort` 与运行中工具竞速的场景；`abortMode='self'` 的工具自行返回精确结果，外层不覆盖。

---

## 9. 时序图：上下文压缩

```mermaid
sequenceDiagram
  autonumber
  participant Loop as ReActLoop
  participant Cmp as Compactor
  participant Ctx as ContextManager
  participant Prov as LLMProvider
  participant Host as 宿主

  Loop->>Cmp: maybeCompact()
  Cmp->>Ctx: shouldCompact()
  Ctx-->>Cmp: token > maxTokens × 0.8

  Cmp->>Ctx: getCompactableRange()
  Note over Ctx: system 之后 → 切点之前<br/>切点回溯到 assistant 父消息，不拆散 tool 对

  Cmp->>Cmp: range 序列化为 transcript
  Cmp->>Prov: chat(五段式摘要提示词, temperature=0, maxTokens=800, 无 tools)
  Prov-->>Cmp: LLMRequest

  alt 摘要成功
    Cmp->>Ctx: estimateAfterCompact(summary)
    alt 仍超阈值（仅常规压缩）
      Cmp-->>Loop: return false（防抖跳过）
    else 可应用
      Cmp->>Ctx: compact(summary)
      Cmp->>Host: onSummary(summary)（会话落盘）
      Cmp-->>Loop: yield context_compact(before, after)
      Cmp-->>Loop: return true
    end
  else 摘要失败 / 中断 / 空摘要
    Note over Cmp: 静默跳过，不中断任务
    Cmp-->>Loop: return false
  end
```

`forceCompact()` 差异：跳过阈值检查与防抖判断，用于 `context_limit` 错误后的补救；仍失败则终局 `llmFailed` 并提示"请新开会话"。

---

## 10. 状态图：Session 五态

```mermaid
stateDiagram-v2
  [*] --> idle: create()
  idle --> running: startRun()
  running --> awaiting_confirm: 高危工具确认
  awaiting_confirm --> running: 决议返回
  running --> aborting: abort()
  awaiting_confirm --> aborting: abort()
  aborting --> idle: 本轮收尾
  running --> idle: 终局（任意 SendResult）
  idle --> closed: close()
  running --> closed: close()（补全该轮记录）
  closed --> [*]
```

不变量：

- `running` / `awaiting_confirm` / `aborting` 期间再次 `startRun()` → `SessionBusyError`
- `closed` 为终态，只读；`close()` 幂等
- `abort()` 只终止当前轮，结束后回 `idle` 并可继续下一轮
- 确认端口缺失或抛异常 → 按拒绝处理（fail closed）

---

## 11. 时序图：宿主侧端到端

跨三个进程边界：**renderer（web 包）→ preload → main（electron-main + RPC 包）**。
`agent-core` 只出现在最后一段，整条链对它透明。

### 11.1 分工一览

| 角色 | 实现 | 只做 |
|------|------|------|
| UI | `ChatInput` / `chatStore` | 收集输入、渲染 `Conversation` 快照 |
| 应用服务 | `ChatSessionService`（web） | run 生命周期、事件聚合、RPC 失败兜底 |
| RPC 客户端 | `createRpcClient` + `RpcStreamImpl` | invoke 信封、流帧路由、abort 转发 |
| 桥 | `preload/transport` | `ipcRenderer.invoke` / `on(RPC.STREAM)` |
| RPC 服务端 | `bindIpc` + `RpcRouter` | 分发、流登记、后台泵、终局锁 |
| 服务实现 | `ChatServiceImpl` | 内核 `RunResult` → 契约 `SendResult`；待答表 |
| 会话宿主 | `SessionHost` | 会话持有、忙锁、确认待决表、恢复 |
| 内核 | `Session` + `Agent` | ReAct 循环与事件生产 |

### 11.2 主链路：发送 → 执行 → 事件回传 → 终局

```mermaid
sequenceDiagram
  autonumber
  participant UI as UI（ChatInput / chatStore）
  participant App as ChatSessionService
  participant RPC_R as RPC Renderer
  participant PL as Preload
  participant RPC_M as RPC Main（Router）
  participant Svc as ChatServiceImpl
  participant Host as SessionHost
  participant Sess as Session
  participant Agent
  participant Prov as LLMProvider

  Note over UI,Prov: ① 发送与建流
  UI->>App: send(text)
  App->>App: conversation.beginRun(text) → runId
  App->>RPC_R: gateway.send(text)
  RPC_R->>PL: transport.invoke('chat','send',[text])
  PL->>RPC_M: ipcRenderer.invoke(RPC.INVOKE, { traceId, service, method, args })
  RPC_M->>Svc: Router.dispatch('chat','send')
  Svc->>Host: send(message)
  Host->>Host: requireSession()（忙锁 / closed 同步抛错）
  Host->>Sess: startRun(message)
  Sess->>Agent: run(input)
  Host-->>Svc: AsyncGenerator（尚未启动）
  Svc->>Svc: bridge(gen) + createRpcStream + onAbort 挂钩
  RPC_M->>RPC_M: 识别流 → streamId = randomUUID() → 登记 streams → flushPending
  RPC_M-->>PL: { ok: true, data: { __stream: streamId } }
  PL-->>RPC_R: 响应信封
  RPC_R->>RPC_R: 句柄绑定 streamId（此前已同步返回给应用层）
  RPC_M->>RPC_M: 后台 pump(state)：循环 gen.next()

  Note over UI,Prov: ② 执行与事件回传
  loop 每个 Agent 事件
    Agent-->>Sess: yield AgentEvent
    Sess->>Sess: 附加 sessionId / runId → SessionEvent
    Sess-->>Svc: yield
    Svc->>Svc: bridge 透传（不解释事件语义）
    Svc-->>RPC_M: yield
    RPC_M->>RPC_M: notifyEvent + deliver(next)
    RPC_M->>PL: webContents.send(RPC.STREAM, { streamId, kind:'next', value })
    PL->>RPC_R: 帧回调 → 按 streamId 路由
    RPC_R->>App: stream.on(type) → applyWireEvent
    App->>App: Conversation 聚合（TextPart / ToolCallPart 更新）
    App-->>UI: subscribe 通知 → React 重渲染
  end

  Note over UI,Prov: ③ 终局收口
  Agent-->>Sess: return SendResult
  Sess->>Sess: finishRun：落 RunRecord，状态回 idle
  Sess-->>Svc: return RunResult{ runId, outcome }
  Svc->>Svc: toSendResult(outcome)
  Svc-->>RPC_M: return SendResult
  RPC_M->>RPC_M: close(completed)（终局锁：只允许一个 end 帧）
  RPC_M->>PL: { streamId, kind:'end', result }
  PL->>RPC_R: onEnd 回调
  RPC_R->>App: onEnd(end)
  App->>App: endTurnFromWire → 清 active
  App-->>UI: 状态复位（可再次发送）
```

### 11.3 控制面：确认 / ask_user / 中断 / 重连恢复

```mermaid
sequenceDiagram
  autonumber
  participant UI as UI
  participant App as ChatSessionService
  participant RPC_R as RPC Renderer
  participant PL as Preload
  participant RPC_M as RPC Main
  participant Svc as ChatServiceImpl
  participant Host as SessionHost
  participant Agent

  Note over UI,Agent: A. 高危工具确认
  Agent-->>Host: yield tool_call_confirm
  Host->>Host: 转发前登记 confirmTargets[sessionId:runId:toolCallId]
  Host-->>UI: （经事件流）tool_call_confirm
  UI->>App: confirm(ok)
  App->>RPC_R: gateway.confirmTool(toolCallId, ok)
  RPC_R->>PL: invoke('chat','confirmTool')
  PL->>RPC_M: RPC.INVOKE
  RPC_M->>Svc: confirmTool
  Svc->>Host: confirm(toolCallId, ok)
  alt 决议命中待决项
    Host->>Host: pendingConfirms.resolve(ok)
  else 决议早于登记到达
    Host->>Host: earlyDecisions 暂存（TTL 内等待登记）
  else 未知 toolCallId
    Host->>Host: 直接丢弃（不跨轮次暂存）
  end
  Host-->>Agent: onConfirm resolve → 放行 / 拒绝
  App->>App: resolveConfirm 更新确认卡片状态

  Note over UI,Agent: B. ask_user
  Agent-->>UI: （经事件流）tool_call_start(tool=ask_user，参数含 question)
  UI->>App: answerUser(toolCallId, response)
  App->>RPC_R: gateway.answerUserInput
  RPC_R->>RPC_M: invoke('chat','answerUserInput')
  RPC_M->>Svc: answerUserInput
  Svc->>Svc: pendingAsks.get → resolve（first-wins，未知/重复静默忽略）
  Svc-->>Agent: requestUserInput resolve → 工具继续

  Note over UI,Agent: C. 中断
  UI->>App: stop()
  App->>App: 本地 endRun(aborted)，界面立即复位
  App->>RPC_R: stream.abort()
  RPC_R->>RPC_M: invoke('__stream','cancel',[streamId])
  RPC_M->>RPC_M: performAbort → 触发 abortHooks
  RPC_M->>Svc: hook：settleAsks()（answerUserInput 立即降级为空回答）
  RPC_M->>Host: hook：sessionHost.abort()
  Host->>Agent: session.abort()
  Agent->>Agent: aborted = true / controller.abort() / currentRequest.abort()
  RPC_M->>Svc: gen.return() → bridge finally 收口
  Svc-->>RPC_M: 生成器结束
  RPC_M->>PL: end{ aborted }
  Note over RPC_M: 终局锁保证不会出现第二个 end

  Note over UI,Agent: D. 渲染进程重连
  App->>RPC_R: getSession()
  RPC_R->>RPC_M: invoke('chat','getSession')
  RPC_M->>Svc: getSession
  Svc-->>App: status ≠ idle（旧流已失联）
  App->>RPC_R: recover()
  RPC_R->>RPC_M: invoke('chat','recover')
  RPC_M->>Svc: recover()
  Svc->>Svc: settleAsks()
  Svc->>Host: recover() → abort() + waitUntilIdle()
  Host-->>Svc: 会话回到 idle
  Svc-->>App: SessionInfo{ idle }
```

### 11.4 关键约定

| 约定 | 原因 |
|------|------|
| 流式方法**同步返回句柄**，`streamId` 等 invoke 响应回来才绑定 | 应用层可以在首个事件到达前就挂好监听，不丢帧 |
| 忙锁 / closed 在 `Host.send()` **同步抛错** | 延迟到生成器首次 `next()` 会变成 `RPC_HANDLER_ERROR`，绕开 `chat.BUSY` / `chat.CLOSED` 业务码翻译 |
| 业务失败用失败流承载，不 throw | throw 只会被 Router 包成通用 handler 错误，UI 拿不到业务码 |
| 终局只发一个 `end` 帧（终局锁） | 取消、异常、正常完成三条路径可能竞争，重复 end 会让应用层重复收口 |
| 中断先 `settleAsks` 再 `sessionHost.abort()` | 先解除宿主侧挂起（提问降级为空回答），内核才能无悬空回调地自然终局 |
| 确认决议 first-wins + 早到暂存 | 用户点击可能先于 `tool_call_confirm` 事件到达主进程；也不能跨轮次串用 |
| 应用层先本地 `endRun(aborted)` 再发 cancel | 界面即时复位，不依赖 cancel 往返；真正的终局仍由 `onEnd` 覆盖 |
| `recover()` 在渲染进程重建时主动调用 | reload 后旧流句柄消失，主进程泵仍在跑，不恢复会永久 `chat.BUSY` |

---

## 附：目录 → 图 对照

| 目录 / 文件 | 对应图 |
|------------|--------|
| `agent/Agent.ts` | §2 |
| `agent/ReActLoop.ts`、`LLMCaller.ts`、`ToolOrchestrator.ts`、`Compactor.ts` | §2 |
| `agent/AgentEvents.ts`、`ToolEventBuilder.ts`、`normalizeDanglingToolCalls.ts` | §2、§7 |
| `llm/LLMProvider.ts`、`OpenAICompatible.ts`、`OpenAIAccumulator.ts`、`MockProvider.ts` | §3 |
| `tools/base.ts`、`ToolManager.ts`、`toolProfiles.ts`、各工具目录 | §4 |
| `tools/support/` | §4 |
| `context/ContextManager.ts` | §9 |
| `session/` | §5、§10 |
| `agent/events.ts`、`tools/types.ts`、`errors/kinds.ts`、`capabilities/` | §6 |
| `packages/web/src/application/ChatSessionService.ts` | §11 |
| `packages/web/src/infrastructure/bridge/`、`presentation/hooks/useChatStream.ts`、`presentation/store/chatStore.ts` | §11 |
| `libs/rpc/src/renderer/`、`preload/`、`main/` | §11 |
| `packages/electron-main/src/rpc/services/ChatServiceImpl.ts`、`SessionHost.ts`、`src/preload/` | §11 |
