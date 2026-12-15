# Agent 引擎（ReAct 循环）

> 本文档是 Agent 引擎子系统的**持续性设计文档**，随代码演进同步更新。
> 上下文管理的详细设计见 [context-management.md](./context-management.md)；单次变更走 `openspec/changes/`。

## 1. 定位

Agent 是整个引擎的编排中枢，实现 ReAct（Reasoning + Acting）循环：LLM 思考 → 调用工具 → 观察结果 → 继续思考，直到给出最终答案。对外以 AsyncGenerator 推送事件流，宿主环境（Electron / CLI）消费事件渲染 UI。

## 2. 职责边界

| 职责 | 归属 | 说明 |
|------|------|------|
| ReAct 循环编排（思考/行动/观察） | Agent | 步数上限控制、终止判定 |
| 事件流推送 | Agent | 流式增量 + 生命周期事件 |
| 工具执行调度 | Agent（调）/ ToolManager（执） | Agent 只依赖 Tool 抽象，不认识具体工具 |
| 高危工具确认 | Agent（编排）/ 宿主（决策） | 确认端口必填且 fail closed：缺失或异常一律按拒绝处理，Agent 不关心 UI |
| 上下文压缩编排 | Agent | 摘要区交给 LLM 压缩并应用（数据操作在 ContextManager） |
| 消息存储 / token 估算 | ContextManager | 纯数据结构，见上下文管理文档 |
| LLM 通信 | OpenAICompatibleProvider | OpenAI 兼容流式协议 |

## 3. 核心机制

### 3.1 ReAct 循环流程

每一次迭代（Step，执行单元见 §3.8）依次执行：

```
中断检查 → 上下文压缩检查 → 思考（调 LLM，流式转发）
  → 无工具调用：最终答案，return { status: 'completed', steps }
  → 有工具调用：逐个执行（确认 → 开始 → 执行 → 结果 → 观察回灌）
    → 检测到 finish 工具：return { status: 'finished', steps, summary }
    → 其他工具：回到循环顶部
步数耗尽：return { status: 'maxSteps', steps }
中断：return { status: 'aborted' }
LLM 失败：return { status: 'llmFailed', message, kind, retryable, attempts, hint }
```

### 3.2 事件流契约

| 事件 | 时机 |
|------|------|
| text_delta / tool_call_delta | LLM 流式增量透传（带 `{step, attempt}` 坐标） |
| llm_retry | LLM 请求失败但将自动重试（kind / step / attempt / maxAttempts / delayMs / message） |
| tool_call_confirm | 高危工具执行前（确认端口必填，缺失即拒绝） |
| tool_call_start / tool_call_result | 工具执行前后 |
| message_complete | 一轮 LLM 响应完成（含 step 与 attempt） |
| context_compact | 上下文压缩应用成功（before/after token） |

`tool_call_confirm / tool_call_start` 的 data 额外带 `destructive?: boolean`：取自工具元数据（`ToolManager.isDestructive`），
为真时 UI 标注「此操作无法通过回滚撤销」，不新增第二套危险命令判定。

事件流**只含过程数据**。成功 / 失败 / 超出步数 / 中断等结束语义不走事件，一律由 `run()` 的生成器返回值 `SendResult` 承载：`completed`（含 steps）、`finished`（含 summary）、`llmFailed`（含 `message / kind / retryable / attempts / hint`）、`maxSteps`、`aborted`。

### 3.3 中断机制

`abort()` 做三件事：置中断标志、触发 run 级 `AbortController`、调用在途 LLM 请求句柄（`LLMRequest`，含压缩摘要请求）的 `abort()`。

- **在途 LLM 请求**：连接立即中断，不等流事件到达
- **门控等待**（工具确认 / ask_user）：与 run 级信号 race，立即收口，不依赖宿主把回调 settle 掉
- **标志位检查点**：循环顶部、LLM 流读取中、工具执行间

中断统一以 `SendResult { status: 'aborted' }` 收尾，不抛异常。按中断发生时内核所处位置分三类，三类的**事件流表现**与**终局/落盘结果**不同：

| 分类 | 触发时刻 | 事件流表现 | 上下文 / 落盘 |
|------|----------|-----------|--------------|
| **流式文本中** | LLM 正在输出，尚无完整 assistant 消息 | 若有已输出文本，追加一个 `text_delta`（中断标记）；无输出则无事件 | partial 文本固化为 assistant 消息，末尾追加「（输出被用户中断）」，标记 `interrupted: true` |
| **已声明未执行** | assistant 已声明 `toolCalls`，工具尚未开始执行（含确认等待中） | 逐条 yield `tool_call_result`（`success:false`） | 每个未执行 `tool_call` 回填一条 tool 消息「任务已中断，工具未执行」 |
| **工具执行中** | 工具 `execute` 已开始；`self` 工具自行收口，`race` 工具由外层竞速 | yield 对应 `tool_call_result`（`success:false`、`interrupted:true`） | `self` 工具回流自身精确文案（如「命令执行被中断（进程组已终止）」）；`race` 工具回填「工具执行被中断（可能已产生副作用）」 |

规则：

- 三类都必须保证 **`tool_call` 与 tool 消息成对**：正常路径由 Attempt / ToolBatch 的结构保证（§3.8），崩溃路径由发请求前的规范化兜底；
- 第二类使用「中断」而非「拒绝」文案：中断后不会再有下一轮思考，不能诱导模型调整策略；
- 第三类底层副作用**不回滚、不重放**，只能通过文案提示风险；
- 长任务工具（`run_command` / `web_fetch`）与 `ask_user` 已自行处理取消语义（`abortMode='self'`），不套外层执行竞速，保留自身精确文案；其余工具由外层竞速并提示可能副作用；
- 在 RPC 宿主中，取消会立即关闭事件流；内核改为在后台排空收口，把上述固化/回填结果落盘，见 [rpc-communication.md](../../../electron-main/openspec/systems/rpc-communication.md) §5.5。

**职责边界**：中断由外部发起（宿主调 `Agent.abort()`，或经会话内核 `Session.abort()`）。引擎只保证自身不挂起与历史合法；宿主负责清理自己的等待（确认弹窗、待决表、迟到决议），如 Electron 侧 `SessionHost` 的确认收口。当前不存在 agent-core 主动发起的终止源，因此没有向外的中断通知通道；终局的 `SendResult` 即既有回传通道。

### 3.4 工具确认流

- 工具声明 `requiresConfirmation` 且宿主注入了确认回调 → 先 yield `tool_call_confirm`，再 await 回调
- 回调返回 true 放行；false 拒绝；**回调抛异常按拒绝处理（安全默认）**
- 等待期间与 run 级取消信号 race：`abort()` 立即收口，不等待回调返回；迟到决议被丢弃，不触发工具执行
- 拒绝时不执行工具，但**仍回灌一条 tool 消息**（Function Calling 协议要求每个 tool_call 都有响应），LLM 据此自行调整
- 中断的未执行工具使用独立文案「任务已中断，工具未执行」，与「用户拒绝」区分（中断后不会有下一轮思考，不得误导模型调整策略）
- 未注入回调 → 自动放行（CLI / 自动化场景），不产生 confirm 事件

### 3.5 用户输入流（ask_user）

- `ask_user` 是标准内置工具（`requiresConfirmation=false`），Agent 不做工具名特判
- 工具从 `ToolContext.requestUserInput` 取宿主回调（由 `AgentOptions.onAskUser` 在构造时注入），`ToolManager` 不感知
- 用户回答映射为 ToolResult 回灌，LLM 继续下一轮；未注入回调 / 回调异常 / 空回答均降级为错误观察，不挂起
- 等待期间监听 `ToolContext.signal`（Agent 每个 run 注入的取消信号）做协作式中断：中断返回「用户交互已被中断」的错误观察；进入工具时信号已中断则不触达宿主回调
- **不新增 AgentEvent**：请求随 `tool_call_start.arguments` 留痕，回答随 `tool_call_result` 留痕；交互弹层由宿主回调驱动
- 超时由宿主回调负责；宿主在 `abort()` 时自行关闭交互弹层并清理待决项

### 3.6 上下文压缩编排

每轮循环开头检查阈值；触发时把摘要区序列化为对话记录文本，交给 LLM 生成五段式结构化摘要（目标/进展/文件/决策/待办），应用后 yield `context_compact`。摘要请求**不携带 tools 定义**，防止压缩轮再次触发工具调用。详见上下文管理文档。

### 3.7 错误九分类与重试

Provider 只负责把失败翻译为 `ErrorKind`（映射表见 [llm-provider.md](./llm-provider.md) §5），**是否重试由 Agent 决定**：

| kind | 自动重试 | 策略 |
|------|----------|------|
| `auth` / `bad_request` | 否 | 立即进入 `llmFailed` |
| `aborted` | 否 | 走中断收口 |
| `context_limit` | 一次 | 强制压缩后重试 |
| `stream_broken` / `invalid_output` | 一次 | 立即重试（delay 0） |
| `rate_limit` / `server` / `network` | 最多 3 次 | 1s / 2s / 4s + 0–250ms 抖动；provider 标记 `retryable:false` 时尊重 |

- 重试是 **Attempt 级**（一次 Step 内的一次请求，见 §3.8）：已执行的工具副作用不回滚、不重放；
- 每次重试前 yield `llm_retry`，UI 丢弃半截输出并展示重试提示；
- 终局 `llmFailed` 携带 `{ message, kind, retryable, attempts, hint }`：`retryable` 表示 UI 是否可手动重试，`attempts` 为实际尝试次数，`hint` 为面向用户的处置建议；
- 未带 `kind` 的 Error 事件按 `stream_broken`（可重试一次）兜底，避免未知错误静默终止；
- 退避睡眠与 run 级信号 race，中断时立即停止重试。

### 3.8 执行单元：Run / Step / Attempt / ToolBatch

一次用户发送到终局之间，内核按四层组织执行。四层的**可回滚性不同**，这是重试与中断语义的共同基础。

```
Run            一次用户发送 → 一个 RunRecord / 一个 SendResult
 └─ Step       一次「推理 → 行动」迭代；maxSteps 的计量单位
     ├─ Attempt    一次 LLM 请求尝试（含流式响应）
     └─ ToolBatch  本次成功响应声明的全部工具调用及其终态结果
```

| 单元 | 边界 | 终态 | 可回滚 | 归属 |
|------|------|------|--------|------|
| Run | 一次 `run()` 调用 | `SendResult` | 否；只能由用户发起新 Run | Agent / Session |
| Step | 循环一圈 | 进入下一 Step 或 Run 终局 | 否；只能整体中止 | ReActLoop |
| Attempt | 一次请求—响应往返 | 成功（message_complete）/ 失败（带 kind）/ 中止 | **是**：失败或重试时整段丢弃 | LLMCaller |
| ToolBatch | 一次响应的工具调用集 | 每个 `tool_call` 都有终态结果 | 否；未开始的丢弃，已执行的只提示副作用 | ToolOrchestrator |

规则：

- **Attempt 成功才提交 assistant 消息**。失败 Attempt 已推给 UI 的 `text_delta` 不进入 `ContextManager`；重试时由 `llm_retry` 通知宿主作废该段（所有 LLM 事件带 `{step, attempt}` 坐标，可精确定位）。
- **ToolBatch 保证每个声明的 `tool_call_id` 都产出一条终态 tool 消息**（成功 / 失败 / 拒绝 / 中断）。因此正常路径下历史不会出现悬空 `tool_calls`，配对是结构保证而非补丁。
- **回滚点必须位于副作用之前**：Attempt 在工具执行前结束，所以可以整体丢弃；ToolBatch 一旦开始执行就可能产生副作用，只能中止并记账（见 §3.3 三分类）。
- **崩溃兜底**：进程在 ToolBatch 中途退出时，恢复出的历史可能只有 assistant 而没有 tool 结果；由发请求前的 `normalizeDanglingToolCalls` 补齐（第五期落地），不散落在中断路径里。
- **`context_limit` 重试会改变 Attempt 之间的输入**（先强制压缩），因此"重试"不保证字节级重发；`attempts` 只统计请求次数。
- 工具内部自己的网络重试、压缩摘要那次辅助 LLM 调用，都不构成 Attempt——Attempt 只指驱动决策的那次请求。

> 层边界：v2 方向中 Agent 是运行环境（进程）、Session 属会话层/应用层，见 [v2 架构方向](../../../../docs/blueprint/agent-v2-architecture.md)。v1 实现仍由 Session 承载多轮编排，本期不搬迁。

### 3.9 运行轨迹（观测输出，第七期）

- 内核把 `AgentEvent` 投影为 `TraceEntry`：保留 Step / Attempt / ToolBatch 的结构、状态、耗时、token、
  错误分类、截断/落盘标记；丢弃 `text_delta` 与完整工具结果，避免与 RunRecord 重复存储。
- 内核只声明 `RunTraceSink.append(runId, entry)` 端口；文件、轮转、保留、展示、崩溃推导都由宿主负责。
  sink 失败只记日志，不中断 Run。
- 轨迹是观测数据：不进入 `ContextManager`、不参与恢复、不改变终局；崩溃 Run 由宿主在读取时推导为 `crashed`。
- 与日志的分工：轨迹回答"经过哪些 Step、结果如何"，日志回答"为什么报错、在哪抛异常"；
  两者都以 `runId` 关联，互不替代。

## 4. 关键设计决策

| 决策 | 理由 |
|------|------|
| Agent 只依赖 Tool 抽象 | 内置工具组装内聚在 ToolManager 构造函数中，Agent 零具体工具依赖；新增工具不改动 Agent |
| 确认回调注入而非事件轮询 | 宿主用 Promise 桥接 UI 异步决策，与引擎解耦 |
| 拒绝/失败均回灌 tool 消息 | 保证消息对完整性，OpenAI 兼容协议强制要求 |
| 压缩失败静默跳过 | 压缩是优化手段而非任务本身，失败不应中断用户任务 |
| 中断用标志位而非异常 | AsyncGenerator 中断需在多个 await 点检查，标志位语义清晰、易审计 |
| 门控等待用 run 级 AbortSignal 收口 | 引擎自洽：不依赖宿主 settle 回调；宿主只负责自己的 UI 与待决表 |
| 中断补齐未回灌的 tool 消息 | Function Calling 协议要求消息成对；补齐后同一会话可继续，避免宿主重建会话丢上下文 |
| 中断与拒绝使用不同文案 | 拒绝是用户决策，模型应调整策略；中断是任务终止，不应诱导模型重试 |
| 错误分类在 provider、重试决策在 Agent | 协议错误翻译与重试策略职责分离；换 Provider 不重写重试，换重试策略不动协议层 |
| 重试可见用独立 `llm_retry` 事件 | 复用 text_delta / error 会与增量渲染和终局语义混淆；独立事件可让 UI 明确丢弃半截输出 |
| 中断收口按 `abortMode` 分工：`self` 工具自行终止资源，`race` 工具由外层竞速 | 长任务只有工具自己知道如何清理（进程组 / HTTP）；外层统一竞速会覆盖精确文案且可能留下未清理资源 |
| `ask_user` / `run_command` / `web_fetch` 跳过外层执行竞速 | 这些工具自身已监听取消信号，外层再竞速会覆盖为通用副作用告警 |
| 取消信号向内注入 ToolContext，不向外扩宿主契约 | 中断由宿主发起，宿主本就知道；终局 SendResult 已是回传通道，无重复通知的必要 |
| finish 是标准工具而非硬编码特殊逻辑 | LLM 只能通过工具调用来表达意图；工具机制天然支持 schema 校验、错误回灌、结果回传 |
| Attempt 成功才提交 assistant 消息 | 失败 Attempt 可以自由重试；历史里不会出现半截消息，配对缺口只可能来自进程崩溃 |
| 历史合法性由请求前规范化兜底 | 中断、异常、恢复等所有路径共用同一道不变量，不要求每个退出点各自补齐 |
| 观测与展示分离 | 内核只产出轨迹数据与 `RunTraceSink` 端口，不碰文件/UI；宿主决定落盘、保留与渲染 |
| 轨迹边跑边追加 | RunRecord 结束时才写，无法支撑崩溃定位；逐事件追加、边界 fsync 才能保留现场 |

## 5. 参数默认值

| 参数 | 默认值 | 说明 |
|------|--------|------|
| maxSteps | 10 | 最大思考-行动步数 |
| contextTokens | 8000 | 上下文预算（透传 ContextManager） |
| systemPrompt | 内置代码助手提示词 | 可通过 AgentConfig 覆盖 |
| 摘要输出上限 | 800 token | 压缩编排内部约束 |

## 6. 已知限制与非目标

- LLM Provider 在构造时固定为 OpenAICompatibleProvider，未开放注入（当前只有一种协议，等出现第二种再抽象）
- 无子 Agent / 并行工具执行（工具串行执行）
- 会话持久化与恢复不在 Agent 引擎层，由 [session.md](./session.md) 的 Session 内核承担
- 运行中的长任务工具已接入取消信号：`run_command` 终止进程组、`web_fetch` 中止 HTTP 请求并快速返回 `interrupted`；进程组语义在 Windows 不保证
- 自定义工具若不监听 `ToolContext.signal` 且声明为 `race`，中断仍可能在其内部等待
- 摘要质量依赖模型能力，弱模型可能丢失细节（后续可加"摘要 + 关键消息原文保留"策略）

## 7. 变更记录

| 日期 | 变更 |
|------|------|
| 2026-10-14 | 初版补录：ReAct 循环、事件流契约、中断机制、工具确认流、压缩编排（均已落地实现） |
| 2026-10-16 | finish 工具接入：循环内检测 finish 调用后 return { status: 'finished', summary } 退出；系统提示词追加 finish 使用引导 |
| 2026-10-24 | abort 链路补全：`LLMProvider.chat()` 返回 `LLMRequest` 句柄（events + abort），`Agent.abort()` 经句柄立即中断在途 LLM 请求（此前仅标志位，流挂起时需等下一个事件才生效） |
| 2026-10-25 | 门控等待可中断：run 级 `AbortController` 作为唯一取消源，确认等待与 ask_user 等待均与信号 race，不依赖宿主 settle；中断后补齐未回灌的 tool 消息保证历史成对；`ToolContext` 新增可选 `signal`（向内注入） |
| 2026-11-08 | 第四期：错误九分类与重试（`llm_retry` 事件、`llmFailed` 扩展 `kind/retryable/attempts/hint`）；中断细化为三分类（流式固化 / 未执行回填 / 执行中竞速）；拆分为 ReActLoop / ToolOrchestrator / LLMCaller / Compactor 四模块。理由见 [006-engine-resilience/change.md](../../../electron-main/openspec/changes/006-engine-resilience/change.md) |
| 2026-11-22 | 第四期复审：新增 §3.8 执行单元模型（Run / Step / Attempt / ToolBatch）；明确配对由 Attempt 提交与 ToolBatch 终态结构保证，崩溃路径由请求前规范化兜底；重试的粒度表述由"请求级"统一为"Attempt 级" |
| 2026-12-09 | 第五期承接：发请求前 `normalizeDanglingToolCalls` 补齐悬空调用（只改请求副本）；LLM 事件统一带 `{step, attempt}`；`run_command` / `web_fetch` 接入取消信号并切为 `abortMode='self'`，中断文案由工具自身给出。理由见 [007-tool-metadata-and-safety/change.md](../../../electron-main/openspec/changes/007-tool-metadata-and-safety/change.md) |
