# 变更记录：第四期（引擎健壮性）收尾复审

- 日期 / 期次：2026-11-08 / 第四期（B）
- 触发类型：T3 更优方案（取消收口时序、早到决议缓冲）；T6 实现缺陷（桥接生成器未回传关闭信号、`ask_user` 被外层竞速覆盖）；L2 增量（`llm_retry` 事件、`chat.NOT_INITIALIZED`、`interrupted` 落盘字段）
- 影响层：代码、`systems/`、`docs/planning`
- 原方案：[v1-delivery-plan §3 第四期](../../../../../docs/planning/v1-delivery-plan.md)、
  [change-management §5.3 前提清单](../../../../../docs/planning/change-management.md)

## 0. 记录载体说明

第三期记录（[005-persistence-and-recovery/change.md](../005-persistence-and-recovery/change.md)）要求"第四期从 `006` 起建主 change 包"。
本期仍未在开工前建立含 spec / design / tasks / check 的完整包，按 change-management §5.4 以本目录的 `change.md` 承载复审结论与偏差清单（偏差 D1）。

## 1. 本期完成度

### 1.1 交付物

| 交付物 | 状态 | 代码 / 测试证据 |
| --- | --- | --- |
| 错误九分类词汇与 provider 翻译 | 完成 | [kinds.ts](../../../../agent-core/src/errors/kinds.ts)、[OpenAICompatible.ts](../../../../agent-core/src/llm/OpenAICompatible.ts) `classifySSEError`；[OpenAICompatible.test.ts](../../../../agent-core/src/llm/OpenAICompatible.test.ts) 覆盖 401 auth、429 rate_limit、502 server、400 bad_request、400 含上下文文案 context_limit、空流 stream_broken、畸形 JSON invalid_output、fetch 拒绝 network |
| 重试策略与退避 | 完成 | [LLMCaller.ts](../../../../agent-core/src/agent/LLMCaller.ts) `call/planRetry/backoffMs`；[AgentRetry.test.ts](../../../../agent-core/src/agent/AgentRetry.test.ts) 用假 `sleep/random` 断言 `[1000, 2000, 4000]`、attempts=4、auth 不重试、stream_broken 立即重试、provider `retryable:false` 尊重、context_limit 强制压缩后重试 |
| 重试对用户可见 | 完成 | `AgentEventType.llm_retry`（[events.ts](../../../../agent-core/src/agent/events.ts)）；[Conversation.noteLlmRetry](../../../../web/src/domain/conversation/Conversation.ts) 清空半截并提示；[wireIntake.ts](../../../../web/src/application/intake/wireIntake.ts) 分发 `llm_retry` |
| `llmFailed`/Run outcome 全字段贯通 | 完成 | [ReActLoop.ts](../../../../agent-core/src/agent/ReActLoop.ts) 组装 `kind/retryable/attempts/hint`；[Session.ts](../../../../agent-core/src/session/Session.ts) 原样记账；[ChatServiceImpl.ts](../../../src/rpc/services/ChatServiceImpl.ts) `toSendResult` 透传；[outcome.ts](../../../../web/src/domain/conversation/outcome.ts) `LlmFailureDetails` |
| UI 可重试判断与提示 | 完成 | [MessageItem.tsx](../../../../web/src/presentation/components/Chat/MessageItem.tsx) `canRetry` 按 `kind !== 'aborted' && retryable !== false`；[MessageErrorNotice.tsx](../../../../web/src/presentation/components/Chat/MessageErrorNotice.tsx) 优先 `hint` 并显示尝试次数 |
| 中断三分类 | 完成 | [ReActLoop.ts](../../../../agent-core/src/agent/ReActLoop.ts) `finalizeInterrupted`；[ToolOrchestrator.ts](../../../../agent-core/src/agent/ToolOrchestrator.ts) 执行竞速与 `backfillAborted`；[AgentInterrupt.test.ts](../../../../agent-core/src/agent/AgentInterrupt.test.ts) 覆盖流式固化、确认挂起回填、执行中 `sleep 0.3` 竞速 |
| 中断结果在 UI 可区分 | 完成 | [outcome.ts](../../../../web/src/domain/conversation/outcome.ts) `ToolOutcome.interrupted`；[ToolCallPartView.tsx](../../../../web/src/presentation/components/Chat/parts/ToolCallPartView.tsx) warning 文案「可能已产生副作用」 |
| `SessionHost` 早到确认决议缓冲 | 完成 | [SessionHost.ts](../../../src/rpc/services/SessionHost.ts) `earlyDecisions` + 30s TTL + `timer.unref()`；[SessionHost.test.ts](../../../src/rpc/services/SessionHost.test.ts) 覆盖先到先消费、重复忽略、TTL 过期丢弃 |
| 未初始化会话业务码 | 完成 | [SessionNotInitializedError](../../../../agent-core/src/session/errors.ts) → `chat.NOT_INITIALIZED`（[contracts codes](../../../../contracts/src/errors/codes.ts)、[ChatServiceImpl](../../../src/rpc/services/ChatServiceImpl.ts)）；[chatPipeline.e2e.test.ts](../../../src/rpc/e2e/chatPipeline.e2e.test.ts)「会话未初始化」 |
| RPC 取消后的内核收口 | 完成 | [ChatServiceImpl](../../../src/rpc/services/ChatServiceImpl.ts) 桥接 `finally` 回传关闭；[SessionHost](../../../src/rpc/services/SessionHost.ts) `run` 先中断再排空内核；e2e 三类中断均断言落盘结果 |
| `Agent.ts` 拆分 + testkit 迁移 | 完成 | [Agent.ts](../../../../agent-core/src/agent/Agent.ts) 239 行；ReActLoop 155 / ToolOrchestrator 235 / LLMCaller 293 / Compactor 136；[testkit/session.ts](../../../../agent-core/testkit/session.ts)；纯搬迁提交 `refactor(agent-core): 拆分 Agent 为四模块并迁移 testkit` |
| 截断收口 | 完成 | [ToolManager.ts](../../../../agent-core/src/tools/ToolManager.ts) `TOOL_RESULT_MAX_CHARS=100_000`、`run_command` 保留尾部；[ContextManager.ts](../../../../agent-core/src/context/ContextManager.ts) 移除入口截断；两侧单测覆盖 100KB 头/尾与「不再改写工具结果」 |
| mock transport 全链路 e2e | 完成 | [chatPipeline.e2e.test.ts](../../../src/rpc/e2e/chatPipeline.e2e.test.ts) 覆盖 send / confirm / abort / busy / 九分类重试 / 会话未初始化 / 三类中断 |

### 1.2 结束判定

| 结束判定 | 状态 | 证据 |
| --- | --- | --- |
| 429 / 5xx / 网络自动重试且 UI 可见；超限进入明确终局；auth / bad_request 不重试 | 完成 | `AgentRetry.test.ts`；e2e「stream_broken 重试后完成」「auth 不重试且明细贯通」 |
| 三种中断时刻的消息回填与 UI 状态符合蓝图 4.10；确认/提问待决不挂起 | 完成 | `AgentInterrupt.test.ts`；e2e 三例通过 store 断言落盘；`SessionHost.run` 的 `finally` 统一 settle 确认 |
| 超过 1MB 的文件不读并提示分段 | 完成（既有能力，本期复核） | [ReadFileTool.ts](../../../../agent-core/src/tools/file/ReadFileTool.ts) `MAX_FILE_SIZE_READ` 判定；未被本期改动 |
| 超过 100KB 的工具结果按工具语义截断；ContextManager 不再字节截断 | 完成 | `ToolManager.test.ts` 100KB 头部 / run_command 尾部；`ContextManager.test.ts` 三个「原样保存」用例 |
| 拆分后全量测试与边界检查通过 | 完成 | `pnpm check` 全绿；agent-core 281 / electron-main 163 / web 91 / rpc 93 / fetch-sse 110 |
| 全链路 e2e 覆盖 send/confirm/abort/busy 与三类中断 | 完成 | 同上 e2e 文件 |

## 2. 后续期次前提一致性

| 后续期次 | 前提核对 | 结论 |
| --- | --- | --- |
| 第五期 工具元数据与安全 | `Tool` 当前只有 `name/description/parameters/requiresConfirmation`，元数据是纯加法；`ToolManager.register/getDefinitions` 可承载过滤；`run_command` 用 `spawn(shell:true)` + SIGTERM/SIGKILL，尚未 `detached`/进程组 kill；`ToolResult.interrupted` 已存在 | 无阻断偏差；`requiresConfirmation` 与新增元数据需一次定稳（第五期风险原文）；`interrupted` 与截断方向应并入元数据而非继续硬编码集合 |
| 第六期 项目记忆与验证闭环 | `Run.verification` 字段已在 schema；`SessionScope` 仍只有 `workspace/configSnapshot`，无 `projectMemory`（第三期 D4 未关闭）；Session 目前直接把 `config.systemPrompt` 交给 Agent，没有独立的 prompt 组装缝；`.agent/` 写保护依赖第五期 | 偏差 D4 仍开放：`projectMemory` 需加法字段；首次读 `AGENTS.md` 要避免污染共享 config（按会话组装）。验证失败不改变 Run 状态与本期终局语义无冲突 |
| 第七期 变更审阅 | `Run.changeSet` 已在 schema 但无生产者；写工具仍无 `SnapshotPort` 注入口（第三期 D2 未关闭）；工具执行已集中在 `ToolOrchestrator`，是天然的写前钩子位置；`ToolResult` 无结构化「改动文件」字段 | 偏差 D2 仍开放；第八期前必须先补 `SnapshotPort` 与结构化 changeSet 产出，不能直接消费空字段 |
| 第八期 评测与收口 | 错误九类已稳定并贯通到 `SendResult`/Web `RunError`；mock transport e2e 可直接作为回归底座；MockProvider 支持错误剧本；`012` 执行生命周期锚点未动（可选）；尚无性能测量与 VCR | 无阻断偏差；本期未引入新的全局日志/链路，符合蓝图 4.8 克制原则。第八期需自行补 VCR 与三项性能基线 |
| 第九期（条件） 权限持久化与模式 | `permissions.json` 分区已建但 `version` 未定义（第三期 D5 未关闭）；`SessionHost` 待决项保存完整 `ToolConfirmRequest`（含 `toolCall.name`），可先查清单再弹确认；Plan/Build 依赖第五期白名单；TodoWrite 尚未引入 | 偏差 D5 仍开放；按工具名匹配可行，但确认入口目前只有 `toolCallId`，若需要跨会话权限判定，需在待决项/早到决议里带上会话维度（见 §5 M4） |

## 3. 拆分 `Agent.ts` 发现的问题

### 3.1 职责边界

- `Agent` 只保留装配与取消源（`aborted` / `AbortController` / 在途请求），`run()` 不再承载循环细节；终局判定集中在 `ReActLoop`，重试集中在 `LLMCaller`，工具协议集中在 `ToolOrchestrator`，压缩集中在 `Compactor`。
- 一处边界仍然渗透：`LLMCaller` 需要 `context_limit` 后强制压缩，因此通过生成器依赖 `forceCompact()` 反向调用 `Compactor`。这保持了"压缩由 Agent 编排"的原意，但 `LLMCaller` 不是纯请求层。若后续要独立测试或替换重试器，需要把"失败后动作"外提为策略回调。
- 事件顺序：`context_limit` 的处理顺序是 **`context_compact` → `llm_retry`**（先在 `forceCompact` 内产出压缩事件，再产出重试事件）。这与此前"压缩只在每轮开头"的顺序不同，宿主/UI 不能假设 `llm_retry` 之前一定没有压缩事件。
- `llm_retry` 在退避睡眠**之前**发出，UI 收到即可丢弃半截输出；睡眠与 run 信号 race，取消不会卡在退避上。

### 3.2 临时妥协

- `SELF_ABORTING_TOOLS = new Set(['ask_user'])`：用工具名硬编码绕过外层执行竞速。原因是 `ask_user` 自己已有精确中断文案，外层竞速会覆盖成通用副作用告警。建议第五期把"是否自行处理取消"并入 Tool 元数据（§5 M3）。
- `TAIL_TRUNCATED_TOOLS = new Set(['run_command'])`：截断方向也按工具名硬编码，建议与 `Tool` 元数据一起声明（§5 M5）。
- `AgentOptions.retry?: { sleep, random }` 是测试注入缝，暴露在公共配置上；生产默认值无害，但属于"为测试开的公共面"，v2 可收敛为内部依赖。
- `AgentRun.test.ts` 仍保留自己的 `collect` / `FakeProvider`，与 `testkit/session.ts` 有重复；testkit 只迁了 Session 侧替身，未合并 Agent 侧。

### 3.3 拆分暴露的真实缺陷（已修）

1. **桥接生成器未回传关闭信号**：`ChatServiceImpl.bridge` 的 `finally` 只 settle 提问，不 return 内层生成器；RPC 取消后会话永久停在 `aborting`，固化/回填也不会落盘。已在 `finally` 中回传 `gen.return()`，并由 `SessionHost.run` 先中断再排空内核。
2. **`ask_user` 的中断文案被覆盖**：外层执行竞速在 `isAborted()` 时统一改写为「工具执行被中断（可能已产生副作用）」，把"还没开始执行"误报成"可能已产生副作用"。已通过自身处理取消的工具集合修正。
3. **早到确认决议被当作未知 id 丢弃**：确认帧与 RPC 决议是两条独立通道，UI 可能在登记待决表前回包。原实现直接忽略，测试只能用 `sleep(0)` 迁就；现改为 30s TTL 缓冲并在登记时消费，e2e 已删除 `sleep(0)`。

## 4. 偏差清单

| 编号 | 偏差内容 | 影响 | 建议处置 |
| --- | --- | --- | --- |
| D1 | 未在开工前建立含 spec/design/tasks/check 的 `006` 主 change 包 | 流程 | 本记录承载复审；后续期次开工前建包 |
| D2 | 拆分模块与计划表述不一致：计划写"ReAct 循环 / 工具编排 / 事件发射 / 压缩触发"四块，实际为 `ReActLoop / ToolOrchestrator / LLMCaller / Compactor / AgentEvents` | 文档 | 属于实现层细化，已在 agent-engine.md 记录；不改期次结构 |
| D3 | `ask_user`、`run_command` 的中断/截断策略仍按工具名硬编码 | 第五期 | 与工具元数据一起声明式化（M3/M5） |
| D4 | `SessionScope.projectMemory` 仍未预留 | 第六期 | 第六期加可选字段，无 migration |
| D5 | `permissions.json` 无 `version` | 第九期 | 首次写入时定 schema 版本 |
| D6 | `SnapshotPort` 与 `changeSet` 生产者缺失 | 第七期 | 第七期首任务补端口与结构化改动产物 |
| D7 | RPC 取消后，中断收口结果不再经流回传 | UI/协议 | 已写入 rpc-communication §5.5；若要求流内可见，需改 Router 取消时序（M1） |
| D8 | 早到决议仅按 `toolCallId` 暂存，不带会话/轮次维度 | 多会话（当前不存在） | 若支持多会话并发，改为按 `sessionId:runId:toolCallId` 暂存；当前单活跃会话下风险低 |
| D9 | `retryAfterMs` 字段曾声明但无生产者/消费者 | 无 | 已移除，避免死字段 |

## 5. 需人工决策的分歧点

**M1：取消后是否在流内回传中断收口事件？**

- A（当前实现）：Router 立即 `end{aborted}`，内核后台排空并落盘。取消即时，但收口结果只能从历史/下一轮看到。
- B：Router 延迟关闭，等内核收口后先把固化/回填事件推给 UI，再 `end{aborted}`。
- 倾向 A。理由：取消的第一诉求是"立刻停"，B 会让停止按钮受长任务收口时长影响；且改 Router 取消时序属于协议级变更，会波及所有流与取消测试。若产品更看重"停止后立刻看到回填卡片"，选 B，但需加收口超时兜底。

**M2：重试时已流出的半截文本如何处理？**

- A（当前实现）：收到 `llm_retry` 即清空当前 assistant 内容，显示"正在重试"。
- B：保留半截内容，在其后追加"已重试"标记。
- C：静默重试，仅展示最终结果。
- 倾向 A。理由：满足"重试过程可见"，又避免把两次尝试拼成一段并不存在的模型输出；C 与本期需求冲突。

**M3：`ask_user` 这类"自身处理取消"的识别方式？**

- A（当前）：工具名集合硬编码。
- B：`Tool` 元数据增加 `handlesAbort: boolean`，第五期随元数据一起落地。
- 倾向 B，但不在本期做。理由：A 是临时妥协，B 才能避免新增类似工具时再改内核；本期改工具契约会扩大第五期范围。

**M4：早到确认决议是否要带会话维度？**

- A（当前）：只按 `toolCallId` 暂存，单活跃会话下够用。
- B：`confirmTool` 增加 `sessionId`（协议变更），或暂存时快照当前会话并在消费时比对。
- 倾向 B 中的"快照当前会话并比对"，不扩协议。理由：当前 v1 只有一个活跃会话，实际风险低；但多会话/快速切换会话时，同名 `toolCallId`（测试替身常复用 `call-1`）可能串台。是否现在就做，交由你决定。

**M5：100KB 截断方向是否继续按工具名硬编码？**

- A（当前）：`run_command` 保留尾部，其余保留头部。
- B：并入 `Tool` 元数据的 `truncate` 声明。
- 倾向 B，与 M3 一起在第五期完成。理由：截断方向是工具语义，不应散落在调度器。

**M6：未初始化 `send` 的业务码是否保留？**

- A（当前）：保留 `chat.NOT_INITIALIZED`，并在 rpc-communication §5.3 写明"UI 当前不可达，为诊断与自动化宿主保留"。
- B：移除，继续用 `RPC_HANDLER_ERROR`。
- 倾向 A。理由：分类成本低、可诊断；若你认为"不可达即不该存在"，可在第五期前移除，但需要同步删掉契约码与 e2e。

## 6. 未覆盖风险

| 编号 | 风险 | 说明 / 缓解 |
| --- | --- | --- |
| R1 | 中断后底层副作用继续 | 执行竞速只让内核立即收口，`run_command` 子进程与 `web_fetch` 请求不会被强杀；文案已提示"可能已产生副作用"。进程组 kill 属第五期 |
| R2 | 取消后收口前进程退出 | 后台排空未完成即崩溃时，磁盘只有 Run header，按第三期恢复语义以 `interrupted` + 空消息收口；半截内容与回填丢失。当前无"收口完成"落盘标记 |
| R3 | 后台排空异常 | `SessionHost.run` 捕获并 warn，但不强制把会话置回 idle；若内核在排空时抛错且 Session 自己的 finally 未执行，可能停留在 `aborting`。建议后续补"排空失败 → 强制 close/idle"的兜底 |
| R4 | 退避固定 1s/2s/4s，未使用 `Retry-After` | 对严格限流的 provider 可能过早重试；已移除未消费的 `retryAfterMs` 字段，后续需要时再引入 |
| R5 | `context_limit` 依赖文案正则 | 不同 provider 的 400 文案差异会误判为 `bad_request`（不重试）或漏判；需在第八期用真实录制样本校验 |
| R6 | `stream_broken` / `invalid_output` 重试一次可能重复计费 | 已产出的 token 无法回收；目前无成本统计 |
| R7 | `llm_retry` 漏处理会显示重复文本 | 协议约定宿主必须转发、UI 必须清空；非 OpenAI 兼容宿主需自行实现 |
| R8 | 早到决议跨会话串台 | 见 M4/D8；TTL 30s 缩小窗口，但不消除 |
| R9 | 单会话忙锁下重试期间不可发送新消息 | 重试最长约 7s + 请求时间；用户可取消，但没有"跳过重试"入口 |
| R10 | 中断三分类在 Web 端只覆盖工具卡与文本 | 已完成用户中断的即时复位与历史恢复展示；未做"停止后立即展示回填卡片"（依赖 M1 选择） |

## 7. 变更双同步

- `systems/` 已回填：
  - agent-core：[agent-engine.md](../../../../agent-core/openspec/systems/agent-engine.md) §3.2/§3.3/§3.7、[llm-provider.md](../../../../agent-core/openspec/systems/llm-provider.md) §4.1、[context-management.md](../../../../agent-core/openspec/systems/context-management.md) §2/§3.1、[tool-system.md](../../../../agent-core/openspec/systems/tool-system.md) §4.1、[session.md](../../../../agent-core/openspec/systems/session.md) §4.1
  - electron-main：[rpc-communication.md](../../../openspec/systems/rpc-communication.md) §5.2/§5.3/§5.5/§6/§9、[storage.md](../../../openspec/systems/storage.md) §5/§10
- 权威文档：[v1-delivery-plan.md](../../../../../docs/planning/v1-delivery-plan.md) 新增 §7.3 第四期实施决策（B1–B4），更新 change 包编号说明。
- 变更记录：本文件；无其他 `open` 记录。

## 8. 复审

- 日期：2026-11-08
- 结论：**通过（待人工决策 M1–M6 后进入第五期）**。
- 证据：`pnpm check` 全绿；agent-core 281 / electron-main 163 / web 91 / rpc 93 / fetch-sse 110 项测试通过；无 `.skip` / `.only`。
- 本期未开始第五期任何改动。
