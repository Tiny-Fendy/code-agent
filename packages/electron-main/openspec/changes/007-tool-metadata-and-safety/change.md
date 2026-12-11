# 变更记录：第五期（工具元数据与安全）

- 日期 / 期次：2026-12-09 / 第五期（C）
- 触发类型：原计划（[v1-delivery-plan §3 第五期](../../../../../docs/planning/v1-delivery-plan.md)）
  + 第四期复盘承接项（M1 `normalizeDanglingToolCalls`、M2 事件坐标、M4 早到决议键、M5 截断/落盘）
- 影响层：代码、`systems/`、mock 剧本
- 原方案：[v1-delivery-plan §3 第五期](../../../../../docs/planning/v1-delivery-plan.md)、
  [006 引擎健壮性复盘](../006-engine-resilience/change.md)

## 0. 记录载体说明

本期开工前建立本变更记录，承载范围、设计决策、任务与验收；实现完成后在 §6 补结果与偏差。
不拆 spec / design / tasks / check 四文件，沿用 006 的单文件承载方式（同类偏差见 006 §0）。

## 1. 范围

### 1.1 本期做

1. **工具元数据契约**：`readOnly / destructive / network / requiresConfirmation / paramPatterns /
   abortMode / maxResultSizeChars / truncate`，内置工具全部声明。
2. **`run_command` 安全边界**：危险命令黑名单、env 白名单、进程组终止、尾部保留与落盘试点。
3. **PathGuard 保护目录**：`.git`、`.agent/`。
4. **白名单生成器**：按 `plan` / `build` 产出工具子集 + `ToolManager` 过滤接口；不接 UI 模式。
5. **承接复盘**：请求前 `normalizeDanglingToolCalls`、事件补 `{step, attempt}`、
   早到确认键改为 `sessionId:runId:toolCallId`。

### 1.2 本期不做

Plan/Build 的 UI 与 `ToolPolicy`（第九期）、运行轨迹落盘与面板（第七期）、
快照/diff/回滚（第七期）、Session 上移（v2）、完整权限规则引擎。

## 2. 设计决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-5.1 | 元数据必填；`toDefinition()` 只输出 `name/description/parameters` | 让"忘声明"在编译期暴露；元数据是内核与宿主契约，不暴露给模型 |
| D-5.2 | `destructive` = 可能不可逆地影响**外部**状态；文件写入不算 | 文件写入可由第七期快照回滚；命令/远程写入不能 |
| D-5.3 | `run_command` 落盘目录沿用 M5 决议：`.code-agent/tool-results/<toolCallId>.log` | 与已记录的 M5 决议一致；工作区内可读、需 gitignore |
| D-5.4 | 落盘文件 `0600`、会话关闭清理、默认不记录工具参数到日志 | 输出可能含密钥，先限制暴露面 |
| D-5.5 | `abortMode` 分两步：本期先只在 `ask_user` 用 `self`；`run_command` / `web_fetch` 在完成取消处理后同批切换 | 工具未实现取消清理前标 `self` 会让 abort 挂起 |
| D-5.6 | `normalizeDanglingToolCalls` 只规范化**请求副本**，不改写存储历史 | 历史仍保留真实发生的内容；补齐属请求合法性兜底 |
| D-5.7 | `.git` 读写皆禁；`.agent/` 读放行、写拒绝；受保护判定同时作用于符号链接的真实路径 | `.agent/` 是工具维护的状态，模型需要读配置但不能自我改写；按真实路径判定防止链接绕过 |
| D-5.8 | 白名单由元数据生成：`plan` = `readOnly` 工具，`build` = 全部；不硬编码工具名清单 | 新增内置工具时白名单自动跟随元数据，避免两处清单漂移 |
| D-5.9 | LLM 事件统一带 `{step, attempt}`：`attempt` 在增量/完成事件中为请求尝试序号，在 `llm_retry` 中保持"第几次重试"语义 | 轨迹投影可精确定位；不改变既有 UI 对重试次数文案的理解 |
| D-5.10 | 确认归属由宿主在转发 `tool_call_confirm` 时登记；早到决议键改为 `sessionId:runId:toolCallId`，未知 id 直接丢弃 | RPC 只携带 toolCallId；归属必须来自事件，才能保证跨会话/跨轮次隔离 |

## 3. 元数据契约

`Tool` 新增字段（必填，`paramPatterns` 可选）：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `readOnly` | `boolean` | 不修改工作区、不产生外部副作用 |
| `destructive` | `boolean` | 可能不可逆地影响外部状态 |
| `network` | `boolean` | 会发起网络访问 |
| `requiresConfirmation` | `boolean` | 默认是否需要用户确认（既有字段） |
| `paramPatterns` | `string[]?` | 参数匹配模式；v1 只声明，不用于权限 |
| `abortMode` | `'race' \| 'self'` | 中断收口归属（M3） |
| `maxResultSizeChars` | `number` | 工具层结果预算（M5） |
| `truncate` | `'head' \| 'tail'` | 超预算时的保留方向（M5） |

`ToolManager.clampResult` 改用 `tool.truncate` 决定方向，删除 `TAIL_TRUNCATED_TOOLS`；
内核绝对上限仍为 100KB，`maxResultSizeChars` 由工具自身消费。

## 4. 内置工具目标声明

| 工具 | readOnly | destructive | network | 确认 | abortMode（终态） | 预算 / 方向 |
| --- | --- | --- | --- | --- | --- | --- |
| `list_dir` | ✓ | | | | race | 100K / head |
| `read_file` | ✓ | | | | race | 100K / head |
| `search_by_regex` | ✓ | | | | race | 100K / head |
| `write_file` | | | | ✓ | race | 100K / head |
| `edit_file` | | | | ✓ | race | 100K / head |
| `run_command` | | ✓ | | ✓ | self | 10K / tail |
| `web_fetch` | ✓ | | ✓ | ✓ | self | 100K / head |
| `ask_user` | ✓ | | | | self | 100K / head |
| `finish` | ✓ | | | | race | 100K / head |

## 5. 任务清单

- [x] 5.1 契约：扩展 `Tool` / `BaseTool`，更新 `ToolManager.test.ts` 替身工具
- [x] 5.2 声明：9 个内置工具补齐字段；新增元数据契约测试与 `toDefinition()` 断言
- [x] 5.3 消费：`ToolManager.clampResult` 改读 `truncate`；`ToolOrchestrator` 改读 `abortMode`
- [x] 5.4 `run_command`：黑名单、env 白名单、`detached` + 进程组 kill、尾部 10K、落盘试点
- [x] 5.5 切换 `run_command` / `web_fetch` 为 `self`，补"信号后快速返回"契约测试
- [x] 5.6 PathGuard：`.git` / `.agent/` 写保护，补拒绝用例
- [x] 5.7 白名单生成器 + `ToolManager` 过滤接口，补 plan 集合断言
- [x] 5.8 `normalizeDanglingToolCalls` + 事件 `{step, attempt}` 坐标
- [x] 5.9 早到确认键收窄为 `sessionId:runId:toolCallId`，Run 结束/abort/切换清理
- [x] 5.10 同步 mock 剧本与演示按钮；更新 `tool-system.md` / `agent-engine.md`；`pnpm check`

## 6. 验收

- 所有内置工具声明完整元数据，缺字段无法编译；`toDefinition()` 不含元数据。
- plan 白名单不含写工具与 `run_command`，模型不可见。
- 黑名单命令被拦截；子进程仅拿到白名单 env；abort 后无残留进程。
- `run_command` 长输出保留尾部、退出码在末尾；完整日志落盘、权限 `0600`、可按路径读取。
- 悬空 `tool_calls` 发请求前被补齐，存储历史不被改写。
- `llm_retry` 同时带 `step/attempt`；会话 A 的早到决议不会命中会话 B。
- `pnpm check` 全绿；mock 剧本覆盖新增行为。

## 7. 风险

- 黑名单无法穷举，确认卡片才是最后一道闸。
- env 白名单可能打断 nvm / proxy，需要受控补充入口。
- 进程组语义在 macOS 可用，Windows 不保证。
- 落盘日志可能含密钥：`0600` + 会话清理 + 默认不记录工具参数。
- 元数据命名一旦被第九期消费不宜再改，`destructive` 定义需一次说清。

## 8. 实现结果与偏差

### 5.1–5.3（2026-12-09）

- `Tool` / `BaseTool` 元数据改为必填，9 个内置工具声明完成；`toDefinition()` 仍只输出
  `name/description/parameters`。
- `ToolManager.clampResult` 改读 `Tool.truncate`，删除 `TAIL_TRUNCATED_TOOLS`；
  `ToolOrchestrator` 改读 `Tool.abortMode`，删除 `SELF_ABORTING_TOOLS`。
- 新增 `ToolOrchestrator.test.ts`（self 精确结果 / 默认 race 通用文案），
  `ToolManager.test.ts` 补元数据完整性与头/尾截断用例。
- 验证：agent-core 29 个文件 / 288 个用例通过；`build:agent` 通过。
- 偏差：无。

### 5.4（2026-12-09）

- 新增 `commandSafety.ts`：灾难性命令黑名单（`rm -rf /`、`~`、`$HOME` 及其 `/*` 变体、
  `mkfs`、`dd of=/dev/`、fork bomb）；其余高危命令仍由确认弹窗兜底。
- `RunCommandTool`：env 只传白名单 + `CODE_AGENT_ENV_ALLOW` 补充项；`detached` 进程组 +
  `killTree`（SIGTERM → 宽限 SIGKILL）；abort 时返回 `interrupted:true`；
  输出保留尾部 10K、退出信息置尾；超过 10K 时完整输出落盘到
  `.code-agent/tool-results/<toolCallId>.log`（目录 0700、文件 0600、自动 `.gitignore`）。
- 新增 `RunCommandTool.test.ts` 12 个用例：黑名单、尾部、落盘权限、env 白名单/补充、
  abort/已 abort、cwd 逃逸、超时。
- 验证：agent-core 29 个文件 / 295 个用例通过；`build:agent` 通过。
- 偏差：落盘清理由"会话关闭清理"改为"每次落盘后保留最近 50 个、并删除超过 7 天"；
  会话层尚无关闭钩子，写在工具内更自洽。`abortMode` 仍为 `race`，5.5 再切 `self`。

### 5.5（2026-12-09）

- `WebFetchTool` 接入 `context.signal`：外部取消时同步 `controller.abort()` 中止 HTTP 请求，
  并用 `raceAbort` 兜底（底层实现不响应 abort 也能快速返回）；进入前已中断则不发请求。
  中断结果统一为 `{ success:false, interrupted:true, error:'请求被中断…' }`，
  `requestError` 先判外部中断、再判超时，避免把取消误报成 `[timeout]`。
- `run_command` / `web_fetch` 的 `abortMode` 由 `race` 切为 `self`；两者均已具备
  进程组终止 / HTTP 中止 + 快速返回的自我收口能力。
- 新增用例：`web_fetch` 进入前中断、请求中中断、底层不响应 abort 三种快速返回场景，
  以及两工具的元数据断言（`abortMode='self'`）。
- 验证：受影响 4 个测试文件 58 个用例通过。
- 偏差：无。

### 5.6（2026-12-09）

- `PathGuard.resolveAndValidate` 新增 `{ write?: boolean }` 选项：`.git` 保持读写皆禁，
  `.agent/` 仅拒绝写入（错误码 `path_agent_denied`）；保护判定同时作用于符号链接解析后的真实路径，
  防止经链接绕过。
- 修正 ENOENT 分支：父目录校验抛出的 `PathGuardError`（越界/受保护）不再被内部 catch 吞掉。
- `write_file` / `edit_file` 以 `{ write: true }` 调用；读类工具与 `run_command` 的 cwd 保持默认读语义。
- 新增用例：`.agent` 读放行、写拒绝、深层新建拒绝、链接指向 `.agent` 写入拒绝、错误码断言，
  以及 `write_file` / `edit_file` 的集成拒绝用例。
- 验证：受影响 6 个测试文件 36 个用例通过。
- 偏差：`run_command` 内执行的 Shell 写入不受 PathGuard 约束（无法静态解析命令），仍由确认弹窗兜底。

### 5.7（2026-12-09）

- 新增 `tools/toolProfiles.ts`：`generateToolWhitelist(tools, mode)` 纯函数，
  `plan` 取 `readOnly` 工具、`build` 取全部，不硬编码工具名；`ToolMode` 一并导出。
- `ToolManager` 新增 `getWhitelist(mode)` / `setToolWhitelist(names | null)` / `isToolAllowed(name)`：
  过滤同时作用于 `getDefinitions()` 与 `execute()`（防绕过），`requiresConfirmation` 对白名单外工具返回 false；
  `get()` 不设限，供内核读取元数据。不接 UI、不引入模式开关。
- plan 集合（6 个）：`ask_user / finish / list_dir / read_file / search_by_regex / web_fetch`；
  排除 `write_file / edit_file / run_command`。
- 新增用例：plan/build 名单断言、应用 plan 后定义不可见、执行被拒、确认跳过、`null` 恢复全量。
- 验证：`ToolManager` / `ToolOrchestrator` / `AgentRun` 共 38 个用例通过。
- 偏差：无。

### 5.8（2026-12-09）

- 新增 `agent/normalizeDanglingToolCalls.ts`：纯函数，按「assistant 后连续 tool 消息」分组配对，
  缺失项补在该组末尾（`Error: 工具调用结果缺失，未实际执行…`），返回新数组与补齐清单，不改入参。
- `LLMCaller.attempt` 组请求前对 `contextManager.getMessages()` 的结果做规范化，只改请求副本；
  有补齐时记 `warn`（count + 工具名），存储历史保持原样。
- LLM 事件补坐标：`text_delta` / `tool_call_delta` / `message_complete` 带 `{step, attempt}`，
  `llm_retry` 增加 `step`（`attempt` 维持“第几次重试”语义）；`LLMCaller.call(step)` 由 `ReActLoop` 传入步号。
- 新增用例：补齐函数的配对/插入/纯函数/多组场景 5 例；LLMCaller 请求副本补齐且历史不改写；
  端到端坐标断言（重试后 `attempt: 2`）。
- 同步更新 web mock 事件与既有事件构造夹具补 `{step, attempt}`。
- 验证：`pnpm build:agent` + `pnpm check` 全绿（agent-core 30 文件 / 300 用例，electron-main 163）。
- 偏差：无。

### 5.9（2026-12-09）

- `SessionHost` 新增 `confirmTargets`：转发 `tool_call_confirm` 时登记 `toolCallId → {sessionId, runId}`，
  作为 RPC 决议反查归属的唯一来源；`awaitConfirm` 登记时也会补登记（兼容直接消费事件流的宿主）。
- 早到决议键由 `toolCallId` 收窄为 `sessionId:runId:toolCallId`；未知 id 不再暂存，直接 warn 丢弃。
- 清理时机：`run()` 的 finally（正常结束与中断）按归属清理本轮 target 与早到决议，并兜底拒绝残留待决项；
  `abort()` 与 `close()` 清理早到决议；`newSession()` 经 `abort()` 覆盖。
- 测试替身补 `onAbort` 模拟内核「取消不再等待确认」，并让确认脚本先转发 confirm 事件再调用端口；
  新增未知 id 丢弃、Run 结束跨轮隔离用例，重写早到/ TTL 用例。
- 验证：`pnpm check` 全绿（electron-main 164 用例，含 SessionHost 25 例）。
- 偏差：无。

### 5.10（2026-12-09）

- mock 剧本：新增「危险命令」（`rm -rf /` 经确认后仍被黑名单拦截）与「受保护目录」
  （`write_file` 写 `.agent/config.json` 被 PathGuard 拒绝）两个场景；更新「工具中断」文案为
  工具自身的「命令执行被中断（进程组已终止）」，「长输出」说明尾部保留与落盘路径；默认话术清单同步。
- `ChatInput` 开发态演示按钮追加「危险命令」「受保护目录」。
- 文档：`tool-system.md` 写全元数据契约、第五期截断/落盘现状、PathGuard `.agent`、plan 白名单生成器、
  abort 分工与已知限制；`agent-engine.md` 更新事件坐标、中断三分类的 self/race 表现、崩溃兜底状态与限制。
- 验证：mock JSON 可解析；`pnpm check` 全绿。
- 偏差：`maxResultSizeChars` 仍只是工具自身声明，内核未按工具预算做二次截断；`ToolResult` 仍无结构化截断元数据。

## 9. 期次复审（2026-12-11）

### 9.1 本期完成度

- 5.1–5.10 全部完成（§5 勾选），§6 的验收条目均有实现结果（§8）对应，无遗留 `.skip` / `.only`。
- `pnpm check` 全绿（typecheck + 全仓测试 + 依赖边界六规则）。
- 双同步：`tool-system.md` / `agent-engine.md` 已在 5.10 更新；mock 剧本与演示按钮同步；本期四项偏离均记录在 §8，无悬空项。

### 9.2 后续前提一致性

| 后续期次 | 前提核对 | 结论 |
| --- | --- | --- |
| 第六期 验证 | `Run.verification` 已预留并具备落盘往返；`.agent/` 写保护已完成（5.6）；`run_command` 尾部保留使命令退出码可读（5.4）；`SessionScope.projectMemory` 缺失、宿主无 `AGENTS.md` 读取与 `.agent/` 写入口 | 偏差 D1/D2/D4：均为加法，不改期次结构；D1 已在 6.1 关闭 |
| 第七期 审阅 | `snapshots/` 分区与 `Run.changeSet` 已就绪；事件已带 `{step, attempt}` 坐标（5.8），满足轨迹投影前提；工具元数据 `readOnly/destructive` 稳定，可支撑「高危命令不可回滚」提示；`SnapshotPort` 与保留策略仍缺 | 偏差 D5/D6：端口与文档在第七期首任务补；本期未新增阻塞 |
| 第八期 评测 | 错误分类（第四期）、验证（第六期）、审阅（第七期）为前置；`normalizeDanglingToolCalls` 与事件坐标已具备回放与轨迹断言基础；Provider 注入缝未改动 | 无本期偏差；待第六、七期完成后复核 |
| 第九期（条件） | `ToolPolicy` 只消费本期元数据，字段已按 D-5.1/D-5.2/D-5.8 定稳；`paramPatterns` 只声明不参与匹配（与 Q1 一致）；白名单生成器与 `ToolManager` 过滤接口已就绪；`permissions.json` 版本仍未定义 | 无本期偏差；版本随第九期首次写入定义 |

### 9.3 偏差清单

| 编号 | 偏差内容 | 影响期次 | 建议处置 | 落点 |
| --- | --- | --- | --- | --- |
| D1 | `SessionScope.projectMemory` 未预留 | 第六期 | 加可选字段 `{ sourcePath, content?, oversized? }`；可选字段无 migration | 已完成（6.1） |
| D2 | 宿主尚无 `AGENTS.md` 读取与 prompt 注入缝 | 第六期 | 6.2 在创建会话时读取一次并写入 scope；内核不碰文件系统 | 第六期 6.2 |
| D3 | 「本轮执行了验证命令」的识别规则未定义 | 第六期 | 6.4 前在 spec 定死判定规则（精确命令匹配优先、模型显式声明兜底），否则 UI「未验证」会误报 | 第六期 6.4 |
| D4 | `.agent/` 只有工具侧写保护，宿主没有写入口 | 第六期 | 6.3 由宿主直写验证命令配置；PathGuard 继续拒绝模型写入 | 第六期 6.3 |
| D5 | `maxResultSizeChars` 只声明未消费，`ToolResult` 无结构化截断元数据 | 第七期观测 | 不影响「命令 + 退出码」；第七期轨迹只记录截断标记，不再改结构 | 第七期首任务复核 |
| D6 | `SnapshotPort` 与快照保留策略缺失 | 第七期 | 沿用 005 / 006 记录，第七期首任务补端口与 `storage.md` | 第七期 T1 |
