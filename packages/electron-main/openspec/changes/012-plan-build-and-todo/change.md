# 变更记录：第十期（Plan / Build 双模式与 TodoWrite）

- 日期 / 期次：2026-12-23 / 第十期（第九期顺延项）
- 触发类型：原计划（[v1-delivery-plan §2 第九期](../../../../../docs/planning/v1-delivery-plan.md) 顺延项）
- 影响层：代码（contracts / agent-core / electron-main / web）、`systems/`、mock 剧本

## 0. 记录载体说明

沿用 006–011 的单文件承载方式：范围、决策、任务与验收写在本文；实现完成后在 §4 补结果与偏差。

## 1. 范围

### 1.1 本期做

1. **会话模式（Plan / Build）**：`AgentMode` 作为会话状态写入 `meta.json`，默认 `build`；仅 `idle` 时可切换。
2. **可见性交集**：`模型可见工具 = 全部工具 ∩ 模式白名单 ∩ 权限 allow/deny`；模式比权限更严。
3. **模式提示词**：plan 模式在 system 消息中追加一段（先调查、给分步计划、不落盘），切模式时替换既有 system 消息。
4. **UI 开关**：输入框工具栏 `Segmented` 切换 Plan / Build；流式中置灰。
5. **TodoWrite**：新增 `todo_write` 工具（全量替换语义、只读会话资产）、会话级清单、`todos.json` 落盘、恢复、`todo_updated` 事件、UI 清单面板。
6. **测试与文档**：内核 / 会话 / 宿主 / web 分层测试 + 全链路 e2e；`systems/session.md`、`permissions.md`、`storage.md` 同步。

### 1.2 本期不做

- 规则 DSL / 参数级权限（`run_command(git status)` 这类粒度）。
- 「记住上次选择的模式」偏好、按工作区记忆模式。
- 清单历史版本 / 多清单并存（只保留当前清单快照）。
- Plan 模式产出自动转成清单（模型可在 plan 下自行调用 `todo_write`，但不做强制）。

## 2. 设计决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-12.1 | 模式是**会话状态**（`SessionMeta.mode`），不是 scope 字段 | scope 语义是"创建后不可变"，而模式要能中途切 |
| D-12.2 | 仅 `idle` 可切模式，其余状态抛 `SessionBusyError` | 运行中抽掉工具集会让同一轮的工具表与提示词不一致 |
| D-12.3 | 可见性取交集：模式白名单优先收窄，权限只能进一步剔除 | 否则权限「允许」会成为绕过 plan 的后门 |
| D-12.4 | 判定依据是工具的 `readOnly` 元数据，不按工具名特判 | 新增工具只需正确声明；拦截代码零增长 |
| D-12.5 | 切模式替换既有 system 消息，不追加新消息 | 多条 system 会随切换次数累积，浪费上下文且互相矛盾 |
| D-12.6 | `todo_write` 为 `readOnly: true`、`requiresConfirmation: false` | 不触碰工作区；plan 阶段产出的清单正是执行阶段的输入 |
| D-12.7 | 清单是**会话级**资产，全量替换语义 | 增量 add/update 会让状态漂移难排查；每会话一份符合"任务板"直觉 |
| D-12.8 | 清单状态由 `Session` 从 `tool_call_start` 事件派生并落盘 | 与"Session 从 run_command 结果匹配验证命令"同构；Agent 不按工具名特判 |
| D-12.9 | `meta.json` 的 `mode` 为可选字段，缺省按 `build` 读入，不升 schema 版本 | 旧会话数据必须能直接打开 |
| D-12.10 | `todos.json` 独立分区，不塞进 `meta.json` | 清单更新频率高于 meta，独立文件避免每次更新都重写元信息 |

## 3. 任务清单

- [x] 10.1 契约与内核模式：`AgentMode`、`Agent.setMode`、可见性交集、提示词模式段、`Session.mode` 持久化 + 单测
- [x] 10.2 TodoWrite 工具与清单派生：`todo_write` + `SessionPorts.todos` + `todos.json` 落盘 / 恢复 + 单测
- [x] 10.3 宿主接线：`ChatServiceImpl` / `SessionHost` 的 `setMode` 与清单信息透出、组合根装配 + 单测
- [x] 10.4 Web：模式开关、任务清单面板、store 与 mock bridge + 组件测试
- [x] 10.5 剧本与全链路 e2e：计划模式 / 任务清单剧本 + 链路断言
- [x] 10.6 文档：`session.md` / `tool-system.md` / `permissions.md` / `storage.md` / 三处 `Agent.md` / 交付计划
- [x] 10.7 收口：`pnpm check` 全绿、测试基线数字、偏差汇总

## 4. 实现结果与偏差

### 10.1（2026-12-23）

- 模式词汇：`ToolMode` 更名 `AgentMode`（同一概念从"白名单生成参数"提升为"会话模式"），
  新增 `DEFAULT_AGENT_MODE = 'build'` 与 `isAgentMode`（宿主读盘校验用），不保留旧名别名。
- 内核可见性：`Agent.applyToolPolicy` 改为 `applyVisibility`——**全部工具 ∩ 模式白名单 ∩ 权限 deny**，
  每次都整体重写白名单（不再"全部允许就置 null"），否则切回 build 会留下过期白名单。
  `ToolManager` 新增 `getAllToolNames()`（不受白名单影响的原始清单）。
- 提示词：`composeSystemPrompt(config, mode)` 组装「基础 + plan 段 + 项目记忆追加」；
  `ContextManager.setSystemMessage` 就地替换前导 system（切模式不累积多条互相矛盾的 system，也不触发轮次记账）。
- 会话状态：`SessionMeta.mode?` 为可选字段（旧数据缺省 build，不升 schema）；`SessionStore.updateMode`；
  `Session.setMode` 仅 idle 可切（closed / busy 分别抛 `SessionClosedError` / `SessionBusyError`），
  先改内存与 Agent 再落盘（落盘失败只告警，避免误报切换失败）；`SessionInfo.mode` 暴露给 UI。
- 契约与宿主：`ChatService.setMode(mode)`；`ChatServiceImpl` 转发 `SessionHost.setMode`；
  `JsonSessionStore` 的 `toMeta` 仅在 mode 合法时带键。
- 测试 13 例：Agent 6（plan 隐藏写工具 / build 全量 / 切换后清单与提示词同步且 system 仅一条 / 上下文不丢 /
  权限 allow 不能突破 plan / 权限 deny 在 build 生效）、Session 6（缺省 build 落盘 / 切换落盘与恢复 /
  幂等不推进 updatedAt / 运行中拒绝 / closed 拒绝 / plan 下发给 LLM 的清单不含写工具）、
  契约测试 1（updateMode 往返 + 未设置不造字段）、SessionHost 1（模式转发）。
- 验证：`pnpm check` 全绿，979 项（agent-core 391 / electron-main 264 / web 121 / rpc 93 / sse 110）。
- 偏差：无。

### 10.2（2026-12-23）

- 工具：新增 `tools/todo/`——`TodoWriteTool`（全量替换、空数组清空、`readOnly: true`、无需确认）与
  `types.ts`（`TodoItem` / `TodoStatus` / `normalizeTodos` / `parseTodoItems`）。
  两条 `in_progress` 直接拒绝（成功执行与"至多一项进行中"是一回事，不会产生脏清单）；
  条数上限 20 交给 schema（超限报参数错误，不静默截断）。
- 内核派生：`AgentEvent` 新增 `todo_updated`（由 Session 发出，Agent 不产生）；`Session` 两段式派生——
  `tool_call_start` 记参数、`tool_call_result` **成功**后才提交并落盘（校验失败的清单不落盘），
  提交后 yield `todo_updated`。轨迹投影对 `todo_updated` 返回 null（无审阅价值）。
- 持久化：`SessionStore.saveTodos`；`SessionMetaFile` 之外新增 `sessions/<id>/todos.json`（`TodosFile`）；
  `LoadedSession.todos`（缺失视为空）；`Session.load` 恢复清单；`SessionInfo.todos` 暴露给 UI。
- 测试 13 例：工具 8（元数据 / 回显格式 / 清空 / 两条 in_progress 拒绝 / 非法状态 / 超上限 / 规范化 / 脏参数解析）、
  Session 5（事件 + 落盘 / 恢复保留 / 校验失败不更新 / 未调用不发事件 / 再次提交是替换）；
  契约测试 1（两种 store 的 saveTodos 往返与覆盖语义）；`ToolManager` 内置工具数 9 → 10。
- 偏差：清单随 `chat.getSession` 的 `SessionInfo.todos` 返回，未单独开 `chat.getTodos` RPC——
  `getSession` 已经是 UI 的会话信息入口，多开一条只为读一个数组不划算。
- 验证：`pnpm check` 全绿，994 项（agent-core 404 / electron-main 266 / web 121 / rpc 93 / sse 110）。

### 10.3（2026-12-23）

- RPC 面：`chat.setMode` + `chat.getSession().todos`（清单随会话信息返回，不单独开读接口）。
- 宿主：`SessionHost.setMode` 只转发——状态校验（仅 idle）与落盘都在内核，避免同一套规则在两层各写一遍；
  `ChatServiceImpl.setMode` 直接把内核异常交给 RPC 层，由信封 `RPC_HANDLER_ERROR` 携带原因（`chat.BUSY` 只用于流式终局）。
- 组合根：`todo_write` 是 `ToolManager` 的内置工具，随会话创建自动注册；
  权限设置页的工具清单（`permissions.getTools`）因此自动多出 `todo_write`，无需额外装配。
- 新建会话默认回到 `build`（不继承上一个会话的模式）：模式是会话状态，不是应用偏好；
  「记住上次模式」属偏好层，本期不做（见 §5）。
- 测试 2 例：`ChatServiceImpl` 的 `setMode` 转发与异常透传。
- 验证：`pnpm check` 全绿，996 项（electron-main 268，其余不变）。
- 偏差：任务清单原计划是独立 `chat.getTodos`，改为并入 `SessionInfo.todos`（见 10.2 偏差说明）。

### 10.4（2026-12-23）

- 领域：`ConversationSnapshot` 增加 `mode` / `todos`；`Conversation.setMode`（幂等）/ `setTodos`（整体替换）。
  `AgentMode` / `TodoSnapshot` 定义在领域内（`snapshot.ts`）而不是从 contracts 引入——
  该目录的既有约束是「零外部依赖」，翻译留在 `application/intake`。
- 事件与初始化：`wireIntake` 处理 `todo_updated`（不进消息流）；`ChatSessionService` 在 `getSession` /
  `recover` 后同步模式与清单，新增 `setMode`（先落主进程、成功后才改领域状态）。
- UI：输入框工具栏左侧 `Segmented`（Plan / Build，流式中禁用），切换失败显示行内错误；
  有清单时出现「任务 2/5 · 进行中 1」按钮，点击 `Popover` 展开清单（✓ / ⟳ / ○ 三态，完成项删除线）。
- mock：`chat.getSession` / `chat.recover` 返回 `mode` / `todos`，新增 `chat.setMode`（模块态）；
  开发剧本按钮补「任务清单」入口。
- 测试 2 例：`ChatSessionService.setMode` 只在成功后更新领域模式；`wireIntake` 的 `todo_updated` 整体替换且不生成消息。
- 偏差：清单用浮层而非常驻面板（对话区空间优先，且清单不是每轮都看）；
  切换失败提示用行内文字——本包未引入 antd `message`，不为一个错误提示新增全局容器。
- 验证：`pnpm check` 全绿，998 项（web 123，其余不变）。

### 10.5（2026-12-23）

- 剧本：`dev/mock-script.json` 增加「任务清单」（两次 `todo_write` 全量替换 + `finish`）与
  「计划模式」（先 `write_file` 被拦、再给方案），默认话术菜单同步两条。
  「计划模式」剧本需**先把开关切到 Plan** 再发送，否则 `write_file` 在 build 下会走正常确认流程。
- e2e：`src/rpc/e2e/__tests__/modeAndTodos.e2e.test.ts` 三条——plan 下写工具执行被拒且文件未落盘、
  `todo_write` 发 `todo_updated` 且 `getSession().todos` 一致、切回 build 可用且新会话回到 build。
- 已知行为差异（e2e 发现，不是缺陷）：权限 deny 在发 `tool_call_start` **之前**短路，而模式白名单的拒绝发生在
  `ToolManager.execute` 入口，因此 plan 模式下模型若仍尝试调用写工具，界面会先出现一张工具卡片再显示
  「当前模式不可用」。前者静默、后者可见，取舍是：plan 下"模型试图越界"对用户有诊断价值。
- 验证：`pnpm check` 全绿，1001 项（electron-main 271，其余不变）。

### 10.6（2026-12-25）

- `agent-core/openspec/systems/session.md`：模型树补 `mode` / `todos`；新增 §3.3（模式归属、能力边界、
  切换时机、模式压过 allow、提示词只做引导、拒绝可见性）与 §3.4（全量替换语义、Session 派生、只读声明、落盘）；
  端口契约补 `updateMode` / `saveTodos`；目录布局补 `todos.json`；变更记录补一行。
- `agent-core/openspec/systems/tool-system.md`：内置工具清单补 `todo_write`（第 10 个）；决策补 3 条
  （只读声明使其进入 plan 白名单、全量替换、状态由 Session 派生）；已知限制改为"已接会话模式，但仍是工具名粒度"。
- `electron-main/openspec/systems/permissions.md`：新增 §4.1「与 Plan / Build 模式的关系」
  （交集公式、模式压过 allow、两种拒绝的可见性差异）；已知限制补命令级规则与模式不落 `permissions.json`。
- `electron-main/openspec/systems/storage.md`：布局补 `todos.json` 与 `meta.mode`，`permissions.json` 注释改为已启用。
- 包内文档：`agent-core/Agent.md` 工具表补 `todo_write` 并说明 `AgentOptions.mode`；`electron-main/Agent.md`
  新增「会话模式与任务清单」小节（宿主只转发、`getSession` 带出、`todos.json` 写入方）；
  `web/Agent.md` 补领域词汇与 `setMode` 的"先落主进程"约定。
- 根 `Agent.md`：演示清单补「Plan / Build 与任务清单」一步。
- `docs/planning/v1-delivery-plan.md`：§1.1 新增第十期行（1001 项）、§1.2 收敛段与 §3 第九期状态段改为
  "顺延项已由第十期完成"、§1.3 能控行补模式、§2 状态注更新到 2026-12-25。
- 验证：纯文档改动，`pnpm check` 仍 1001 项全绿。

### 10.7（2026-12-25）

- 收口验证：`pnpm check` 全绿（typecheck + 全仓测试 + 依赖边界 6 条）；`.skip` / `.only` 扫描无命中。
- 测试基线：**1001 项**（agent-core 404 / electron-main 271 / web 123 / rpc 93 / sse 110），
  较第九期收口的 964 项净增 37 项：模式内核 12、`ChatServiceImpl.setMode` 2、`todo_write` 工具 8、
  Session 清单 5、存储契约 1、Web 2、e2e 3、清单展示相关 4（含 `ToolManager` 名单与 `Agent.mode` 断言更新）。
- 偏差汇总（均已在前述小节记录）：
  1. 清单随 `SessionInfo.todos` 返回，未单开 `chat.getTodos`；
  2. 清单用浮层而非常驻面板；切换失败用行内文字而非全局 toast；
  3. 领域层新增自有 `AgentMode` / `TodoSnapshot`，不从 contracts 引入；
  4. plan 下写工具被拒会先出现工具卡片（与权限 deny 的静默短路不同，保留诊断价值）。
- 变更复审：无 `open` 项；§5 两条遗留均为能力边界（偏好层记忆、命令级规则 DSL），
  不阻塞后续期次，也不影响已完成的权限 / 模式 / 清单语义。
- 决策双同步：模式与清单的结论已写入 `agent-core/openspec/systems/session.md`、`tool-system.md`、
  `electron-main/openspec/systems/permissions.md`、`storage.md` 与交付计划。

## 5. 遗留待办

- ~~**记住上次模式（偏好层）**~~：**已由 [013-mode-preference](../013-mode-preference/change.md) 完成**
  （新增 `preferences.json` 存 `defaultMode`，新建会话沿用上次切换的模式）。
- **命令级规则（规则 DSL）**：现在 Plan 模式按工具粒度收窄，`run_command` 整体不可见，因此 plan 阶段
  跑不了 `git status` / `git diff` 这类只读命令。要做到「允许 `git status`、禁止 `git commit`」需要
  `run_command(git status*)` 形式的参数级规则，属规则 DSL 范畴，v1 不做。
  前置：`permissions.json` 的 `version: 1` 已预留升级位，升级时需一次 migration。
