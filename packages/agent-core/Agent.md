# @code-agent/agent-core

> ⭐ Agent 核心引擎 — 项目学习重点

## 职责

Agent 的"大脑"，负责思考—行动—观察的完整循环（ReAct 模式）。
纯 TypeScript 实现，不依赖 UI 框架或 Electron API，可以独立测试、独立运行。

## 核心学习目标

- **ReAct 循环**：理解 Agent 如何通过"思考-行动-观察"迭代解决问题
- **工具调用**：Function Calling 的工作原理，工具注册与调度机制
- **流式输出**：SSE 流解析、AsyncGenerator 异步生成器模式
- **上下文管理**：对话历史维护、Token 窗口控制、上下文压缩策略
- **LLM 接入**：OpenAI 兼容 API 的调用方式与抽象设计

## 目录结构

```
src/
├── index.ts                # 对外导出入口
├── agent/                  # Agent 引擎
│   ├── Agent.ts            # Agent 主类，ReAct 循环
│   ├── ToolEventBuilder.ts # 工具调用事件构建器
│   └── types.ts            # Agent 内部类型
├── tools/                  # 工具系统
│   ├── base.ts             # Tool 接口 + BaseTool（TypeBox schema + 统一校验）
│   ├── ToolManager.ts      # 内置工具组装、注册与调度
│   ├── support/            # 支撑设施
│   │   ├── PathGuard.ts    # 路径越界防护
│   │   ├── FsService.ts    # 文件读写 + 忽略规则集成
│   │   ├── GitIgnoreFilter.ts # .gitignore 过滤
│   │   └── abort.ts        # ABORTED 哨兵 + raceAbort
│   ├── file/               # list_dir / read_file / search_by_regex / write_file / edit_file
│   ├── shell/              # run_command
│   ├── web-fetch/          # web_fetch
│   ├── ask-user/           # ask_user
│   └── finish/             # finish
├── context/                # 上下文管理
│   └── ContextManager.ts   # 对话历史 + Token 预算 + 摘要压缩
├── logging/                # 日志（ConsoleLogger / NullLogger）
└── llm/                    # LLM 接入层
    ├── LLMProvider.ts      # 抽象基类 + LLMRequest 句柄
    ├── OpenAICompatible.ts # OpenAI 兼容实现（委托 Mock 入口）
    ├── OpenAIAccumulator.ts # 流式响应累积
    ├── openai-types.ts     # 协议层原始类型
    └── MockProvider.ts     # 剧本驱动 Mock（env / 类 API 双入口）
```

## 内置工具

| 工具 | 作用 | 需确认 |
| --- | --- | --- |
| `list_dir` | 列目录（支持 `max_depth`） | 否 |
| `read_file` | 读文件 | 否 |
| `search_by_regex` | 正则搜索（复用 ripgrep） | 否 |
| `write_file` | 新建 / 整文件覆盖 | **是** |
| `edit_file` | 精确替换编辑 | **是** |
| `run_command` | 执行 Shell 命令 | **是** |
| `web_fetch` | 抓取网页并转 Markdown（turndown） | **是** |
| `ask_user` | 向用户提问（选项 / 自由文本） | 否 |
| `todo_write` | 维护会话任务清单（全量替换，空数组清空） | 否 |
| `finish` | 主动结束任务并给出总结 | 否 |

工具新增只需实现 `Tool` / `BaseTool` 并在 `ToolManager.createBuiltinTools()` 里加一行；
宿主也可通过 `ToolManager.register()` 追加自定义工具。

**会话模式**：`AgentOptions.mode`（`plan` / `build`，默认 `build`）决定工具可见性——
`plan` 只保留 `readOnly` 工具（`list_dir` / `read_file` / `search_by_regex` / `web_fetch` /
`todo_write`）加控制流工具（`finish` / `ask_user`）。最终可见性 =
全部工具 ∩ 模式白名单 ∩ 权限策略（deny 剔除），`setMode()` 重算并替换 system prompt 的模式段。

## 核心模块说明

### Agent 类

对外主接口。调用 `run(userMessage)` 启动思考循环，返回 `AsyncGenerator<AgentEvent, SendResult>`：
过程事件流式推送，结束语义由生成器返回值 `SendResult` 承载。

**关键设计**：

- 事件驱动：通过事件流向外输出，UI 层订阅事件更新界面
- 可中断：`abort()` 在检查点停止循环、断开在途 LLM 请求、收口确认与 ask_user 等待、补齐未回灌的 tool 消息
- 工具调度：内置工具内聚在 ToolManager 中自动注册，Agent 只依赖 Tool 抽象
- 宿主注入：`AgentOptions` 提供 `onConfirm` / `onAskUser` / `logger`，未注入时确认自动放行、ask_user 降级为错误观察、日志落 NullLogger

### BaseTool（工具基类）

参数契约（009-tool-schema-typebox）：

- 子类以 **TypeBox schema** 作为参数的唯一事实来源，直接持有在 `parameters` 上
- `execute` 收敛在基类：先按 schema 校验，通过后分发到子类 `run`
- `run` 的参数类型由 `Type.Static<S>` 推导，与 schema 强制同源，且保证已校验
- `requiresConfirmation` 声明是否为高危工具

### ToolManager

工具的注册中心：内置工具构造时自动注册，负责 `getDefinitions()`（给 LLM 的 schema 列表）、
按名字查找、`requiresConfirmation(name)` 判定与执行调度。

### LLM Provider

LLM 接入的抽象层，采用适配器模式。

**关键设计**：

- `LLMProvider` 是抽象基类；`chat()` 同步返回 `LLMRequest` 句柄（`events` 异步生成器 + `abort()`），取消能力并入请求抽象
- `OpenAICompatibleProvider` 实现 OpenAI 兼容接口（网络与 SSE 解析复用 `fetch-sse-client`，业务累积在 `OpenAIAccumulator`）
- `MockProvider` 在 `chat()` 入口薄委托：显式 `setMockProvider` > 环境变量 `CODE_AGENT_MOCK_SCRIPT` > 关闭；剧本耗尽默认报错不回退真实 LLM
- 未来接入其他模型只需新增一个 Provider 类

### ContextManager

上下文窗口管理器。

**关键设计**：

- 维护对话历史
- Token 预算控制（默认 `DEFAULT_MAX_TOKENS = 8000`，超过 80% 触发压缩）
- 上下文压缩：摘要区交给 LLM 生成结构化摘要后替换，保留头部 system 消息与尾部最近消息

## 事件流协议

Agent 通过 AsyncGenerator 向外推送事件，事件类型由本包 `src/agent/events.ts` 定义：

| 事件 | 触发时机 |
| --- | --- |
| `text_delta` | LLM 流式返回文字片段 |
| `tool_call_delta` | LLM 流式返回工具调用增量 |
| `tool_call_start` | 开始执行工具 |
| `tool_call_confirm` | 高危工具执行前请求用户确认 |
| `tool_call_result` | 工具执行完成 |
| `message_complete` | 一轮 LLM 响应完成 |
| `context_compact` | 上下文压缩完成 |

结束语义不走事件，由 `run()` 生成器返回值 `SendResult` 表达，穷尽 5 态：
`completed` / `finished` / `llmFailed` / `maxSteps` / `aborted`。

## 开发约定

1. **保持纯 TS**：不引入 React、Electron 等 UI/平台相关依赖
2. **依赖装配**：内置工具由 ToolManager 自动注册、Agent 零具体工具依赖；宿主通过 `AgentOptions` 注入交互与日志能力
3. **事件驱动**：对外输出只用事件流，不直接操作 UI
4. **错误可恢复**：工具执行失败不应导致整个 Agent 崩溃，错误信息回灌给 LLM 继续思考
5. **可测试**：核心逻辑可以在不启动 Electron 的情况下写单元测试
6. **文档分层**：`openspec/changes/` 放单次需求文档；`openspec/systems/` 放核心子系统的方案设计文档（Agent 引擎、工具系统、上下文管理、LLM 接入、日志系统）——规范见根 Agent.md

## 文档索引

**changes/**（按创建顺序）：

`001-file-tools` · `002-context-compaction` · `003-finish-tool` · `004-mock-provider` ·
`005-sse-client-integration` · `006-logging` · `007-ask-user-tool` · `008-web-fetch-tool` ·
`009-tool-schema-typebox` · `010-abortable-gates` · `011-session-kernel`

**systems/**：

- [Agent 引擎](./openspec/systems/agent-engine.md)
- [会话（Session 内核）](./openspec/systems/session.md)
- [工具系统](./openspec/systems/tool-system.md)
- [上下文管理](./openspec/systems/context-management.md)
- [LLM 接入](./openspec/systems/llm-provider.md)
- [日志系统](./openspec/systems/logging.md)

## 构建

```bash
pnpm --filter @code-agent/agent-core build
```

监听模式：

```bash
pnpm --filter @code-agent/agent-core dev
```

测试（Vitest，`test/` 按 `src/` 目录镜像组织）：

```bash
pnpm --filter @code-agent/agent-core test
```

## 依赖

- `fetch-sse-client` — SSE 流式请求（超时 / 取消 / 重连 / 错误分类）
- `typebox` — 工具参数 schema 与校验
- `ignore` — `.gitignore` 规则解析
- `ripgrep` — `search_by_regex` 的检索内核
- `turndown` — `web_fetch` 的 HTML → Markdown 转换
