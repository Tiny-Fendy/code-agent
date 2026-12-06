# LLM 接入（Provider 抽象与三层拆分）

> 本文档是 LLM 接入子系统的**持续性设计文档**，随代码演进同步更新。
> 单次需求变更走 `openspec/changes/`（spec / design / tasks / check）。

## 1. 定位

LLM 接入层负责与模型服务通信：组装聊天补全请求、消费 SSE 流式响应、把协议层数据翻译为 LLM 层事件（LLMEvent），供 Agent 引擎消费。当前唯一实现是 OpenAICompatibleProvider，覆盖 OpenAI 官方、DeepSeek、Moonshot 及 vLLM / Ollama 等遵循 `/chat/completions` 流式协议的服务。

## 2. 三层架构

LLM 接入按职责拆为三层，网络与业务严格分离：

```
┌─────────────────────────────────────────────────────────┐
│ chat() 编排层（OpenAICompatibleProvider）                │
│   组装请求体 → 驱动 SSEClient → 把数据翻译为 LLMEvent     │
├─────────────────────────────────────────────────────────┤
│ 业务状态累积层（OpenAIAccumulator）                      │
│   tool_calls 按 index 累积、arguments 增量 JSON 拼接、    │
│   流末组装完整 ChatMessage                               │
├─────────────────────────────────────────────────────────┤
│ 网络协议层（fetch-sse-client 包，libs/fetch-sse-client） │
│   HTTP + SSE 解析 + JSON 解析 + [DONE] 哨兵 + 超时/取消  │
└─────────────────────────────────────────────────────────┘
```

## 3. 职责边界

| 职责 | 归属 | 说明 |
|------|------|------|
| 请求体组装（model/messages/tools/temperature） | Provider.chat() | ToolDefinition → OpenAI function schema 的映射在此完成 |
| SSE 传输、解析、超时、取消 | fetch-sse-client | 见 libs/fetch-sse-client/openspec/systems/fetch-sse-client.md |
| `[DONE]` 哨兵处理 | fetch-sse-client | 库内消化，Provider 收到的 done 即流终结 |
| chunk.choices[0].delta 结构解读 | Provider.chat() | content / tool_calls 分支判断 |
| tool_calls 增量累积 | OpenAIAccumulator | 按 index 归位，arguments 逐段拼接，流末统一 JSON.parse |
| LLMEvent 产出 | Provider.chat() | text_delta / tool_call_delta / message_complete / error |
| 请求取消 | LLMRequest.abort() | 句柄随 chat() 返回，直接代理 SSEClient.abort()；按请求粒度，无共享可变状态 |

## 4. 事件模型（LLMEvent）

| 事件 | 时机 |
|------|------|
| text_delta | content 增量到达 |
| tool_call_delta | tool_calls 增量到达（携带累积中的部分参数，供 UI 实时展示） |
| message_complete | 一条 assistant 消息组装完成（content + 完整 toolCalls） |
| error | 网络 / 超时 / HTTP / 解析失败（由 SSEClientError 映射） |

chat() 返回 `LLMRequest` 句柄：`events`（AsyncGenerator\<LLMEvent\>）最后一定以 message_complete 或 error 收尾；`abort()` 立即中断在途请求。发送与取消同属请求生命周期，随句柄一并返回。

### 4.1 错误九分类（provider 侧翻译）

`error` 事件的 data 携带 `LLMErrorData { message, kind, retryable, status?, hint? }`。provider 只负责**翻译**，是否重试由 Agent 决策（策略见 [agent-engine.md](./agent-engine.md) §3.7）。

| kind | 判定来源 | 默认 retryable |
|------|----------|----------------|
| `auth` | HTTP 401 / 403 | 否 |
| `rate_limit` | HTTP 429 | 是 |
| `server` | HTTP ≥ 500 | 是 |
| `network` | fetch 拒绝 / 连接失败 / 408 / 超时 | 是（provider 标记 `retryable:false` 时尊重，如总时长超时） |
| `bad_request` | HTTP 400 且非上下文文案 | 否 |
| `context_limit` | HTTP 400 且文案命中上下文超限正则 | 是（由 Agent 压缩一次后重试） |
| `stream_broken` | 流结束但无内容（无 `[DONE]` / `choices` 全空） | 是 |
| `invalid_output` | SSE data 行 JSON 解析失败 | 是 |
| `aborted` | 用户取消（不产生 error 事件，走中断收口） | 否 |

未识别的错误保留原文案，`kind` 缺省时由 Agent 按 `stream_broken` 兜底。

## 5. 关键设计决策

| 决策 | 理由 |
|------|------|
| SSE 传输独立为 fetch-sse-client 包 | 网络协议层与业务协议层解耦；作为开源产出物独立演进；Provider 不再内联手写 reader/decoder/buffer 逻辑 |
| tool_calls 累积独立为 OpenAIAccumulator 类 | arguments 增量拼接是有状态业务逻辑，从 chat() 的流循环中抽出后可独立单测；chat() 只留编排 |
| chat() 返回 LLMRequest 句柄（events + abort） | 取消是请求的基础能力：SSEClient 的事件驱动 API 在 Provider 内部适配为生成器，abort() 直接代理 SSEClient.abort()，不经 signal 桥接；按请求粒度持有，并发安全 |
| Provider 构造时固定为 OpenAICompatible，不抽象注入 | 当前只有一种协议，等出现第二种再抽象（Agent 引擎文档已记录此决策） |
| 协议层原始类型（OpenAIStreamChunk 等）独立存放 openai-types.ts | 避免实现文件内联匿名嵌套类型，保持接口结构清晰可复用 |
| 错误以 LLMEvent(error) 事件产出而非抛出 | 与 Agent 引擎的事件流消费模型对齐；SSEClientError 的 type/status 映射进 error message |
| Mock 切换点收在 chat() 入口，不开放 Provider 注入 | Mock 是开发态工具而非正式功能，不值得动公共 API；Agent / 调用方零改动，外部零感知（见 §6） |

## 6. MockProvider（开发态剧本驱动）

定位：开发态工具而非正式功能，用于半流程验证（除 LLM 外的全链路：工具链、确认流、压缩、finish）与问题复现，不消耗 token。

关键设计（详见 `openspec/changes/004-mock-provider/design.md`）：

- **外部零感知**：`chat()` 入口 `if (mockEnabled()) { return mockRequest(params); }` 薄委托，Agent / contracts / 调用方零改动；未来三层重构后委托仍位于编排层入口，不冲突
- **事件同构硬约束**：Mock 合成的事件 data 形状与真实 Provider 输出逐字段对齐（TextDelta 分块、ToolCallDelta 累积形状、MessageComplete 完整消息），保证 Agent 全链路被真实驱动
- **双入口与优先级**：显式 `setMockProvider()`（动态剧本全能力，函数条目可检查 `params.messages` 做有状态剧本）> 环境变量 `CODE_AGENT_MOCK_SCRIPT`（JSON 剧本：消息数组或 `{ scenarios }` 场景配置，按最后一条 user 消息命中，首次调用惰性加载）> 关闭；场景条目可含分支节点 `{ branch: [{ whenToolContains, turns }], default }`，按最后一条 tool 消息内容展开
- **fail-loud**：env 配置失败进入错误态单例反复报错，绝不静默回退真实 LLM；剧本耗尽默认 Error 事件显式暴露（可选 loop 重复最后一条）
- **测试隔离**：`clearMockProvider()` 清除全部 mock 状态（含 env 惰性缓存）；`calls` 记录收到的全部请求供断言

## 7. 实施状态

- [x] 协议层类型独立（openai-types.ts）
- [x] fetch-sse-client 独立成包（libs/fetch-sse-client，API v2 定稿）
- [x] MockProvider 与切换机制落地（§6）
- [x] OpenAIAccumulator 类抽离
- [x] Provider.chat() 改造为三层编排（删除内联 SSE 解析；mock 委托保留在编排层入口）
- [x] chat() 返回 LLMRequest 句柄（events + abort），取消能力并入请求抽象（2026-10-24）

## 8. 已知限制与非目标

- 严格解析策略：畸形 data 行以 error 事件终结流（对齐 fetch-sse-client），不做静默跳过
- 未开放 reconnect / 自定义超时配置（库默认 connect 10s / read 30s / total 0；重放语义敏感，开放前需单独评估）
- provider 不做重试与限流；重试由 Agent 的 LLMCaller 负责（§4.1、agent-engine §3.7）
- 未实现 token 用量统计
- 已输出的 partial 文本在重试时由 Agent 侧丢弃，provider 不做续传
- 仅支持 OpenAI 兼容流式协议（`/chat/completions` + SSE）
- Mock 不做录制/回放、不模拟 token 用量

## 9. 变更记录

| 日期 | 变更 | 关联 change |
|------|------|------------|
| 2026-10-16 | 协议层类型独立：SSEChunk 等内联类型提取至 openai-types.ts，AccumulatedToolCall 接口抽离 | — |
| 2026-10-17 | 三层拆分方案定稿：fetch-sse-client API v2（类 + 事件驱动）设计完成；本文档补录，填掉 systems README 中"LLM 接入—待记录"占位 | libs/fetch-sse-client API 重设计讨论 |
| 2026-10-18 | MockProvider 落地：剧本驱动 + 双入口切换（chat() 入口委托），新增 §6 MockProvider 与已知限制小节 | mock-provider |
| 2026-12-05 | Mock 剧本支持场景配置：`{ scenarios: [{ trigger, turns }], default }`，按最后一条 user 消息命中并重置游标；支持错误条目与流式延迟；`dev/mock-script.json` 改为多场景演示剧本 | 006-engine-resilience（复盘续） |
| 2026-12-06 | Mock 场景支持分支节点：`{ branch: [{ whenToolContains, turns }], default }`，按最后一条 tool 消息展开；确认允许/拒绝、ask_user 选项可走不同收尾 | 006-engine-resilience（复盘续） |
| 2026-10-19 | 三层拆分落地：chat() 接入 SSEClient（push-pull 队列桥接）、OpenAIAccumulator 独立成类；畸形 data 从静默跳过改为 error 终结，新增超时能力；错误 message 统一 `[type]` 前缀 | sse-client-integration |
| 2026-11-08 | 错误九分类：error 事件携带 `kind/retryable/status/hint`，新增 §4.1 映射表；空流（无 `[DONE]` 且无内容）由静默结束改为 `stream_broken`；请求体剥离 `interrupted` 本地标记 | 006-engine-resilience |
