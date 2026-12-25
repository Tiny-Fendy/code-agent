# 工具系统（ToolManager 与工具生命周期）

> 本文档是工具系统子系统的**持续性设计文档**，随代码演进同步更新。
> 文件工具的原始变更记录见 `openspec/file-tools/`；单次变更走 `openspec/changes/`。

## 1. 定位

工具系统是 Agent 的"手脚"：把 LLM 的 Function Calling 决策转化为对真实环境（文件系统、Shell、网络）的操作。由三部分组成——**接入标准**（工具长什么样）、**调度中心**（ToolManager）、**工具实现**（file/、shell/、web-fetch/、ask-user/、finish/）。

## 2. 职责边界

| 职责 | 归属 | 说明 |
|------|------|------|
| 接入标准定义 | base.ts | Tool 接口 + BaseTool 抽象类（含参数 schema 统一校验入口） |
| 内置工具组装 | ToolManager 构造函数 | 唯一知道"有哪些内置工具"的地方 |
| 自定义工具注册入口 | ToolManager.register / registerAll | 宿主环境注入扩展能力 |
| Schema 导出 / 按名执行 / 确认查询 | ToolManager | 面向 Agent 的三个调度接口 |
| 路径安全 | PathGuard | 校验路径不逃逸出项目根目录，并保护 `.git` / `.agent` |
| 文件操作公共设施 | FsService | 文件读写等共享逻辑 |
| 工具能力实现 | file/（5 个）、shell/（1 个）、web-fetch/（1 个）、ask-user/（1 个）、finish/（1 个） | 纯能力类，不关心谁注册它 |

## 3. 接入标准（领域知识）

新工具接入只需继承 `BaseTool<typeof 参数schema>` 并声明完整元数据（必填，`paramPatterns` 可选）：

| 元数据 | 用途 |
|--------|------|
| name | LLM 调用名（kebab-case，全局唯一） |
| description | 给 LLM 的能力描述 |
| parameters | TypeBox schema——**参数的唯一事实来源**（见下方契约） |
| requiresConfirmation | 是否高危（执行前需用户确认） |
| readOnly | 不修改工作区、不产生外部副作用（plan 白名单依据） |
| destructive | 可能不可逆地影响**外部**状态（文件写入不算，可靠快照回滚） |
| network | 会发起网络访问 |
| paramPatterns | 参数中与破坏性操作相关的字段名；v1 只声明，不参与权限匹配 |
| abortMode | `race`：外层与取消信号竞速；`self`：工具自身监听信号并精确收口 |
| maxResultSizeChars | 工具层结果预算（工具自身消费） |
| truncate | 内核超限截断时的保留方向（`head` / `tail`） |

元数据只属于内核与宿主契约：`toDefinition()` 仍只输出 `name/description/parameters`，不暴露给模型。

### 参数契约（schema 同源）

每个工具的参数以模块级 TypeBox schema 为唯一事实来源，一份定义三处消费：

- **发给 LLM**：schema 运行时就是 JSON Schema（draft-07 风格），`toDefinition()` 原样透传
- **编译期类型**：`run` 的参数类型写作 `Type.Static<typeof schema>`，与 schema 由同一泛型推出，编译器强制同源
- **运行时校验**：`BaseTool.execute` 统一入口——惰性编译 `Validator` 缓存 → `Check` 快速路径 → 失败时 `Errors` 拼结构化错误（`参数校验失败: /path: message`）回灌 LLM

子类只实现 `protected abstract run(params, context)`，**不得覆写 `execute`**——「run 拿到的参数已校验」由基类保证。

**校验分工**：形状（类型/必填/枚举/范围）一律进 schema；schema 表达不了的语义（trim 后空白、`new URL()` 可解析性、协议白名单、PathGuard 越界、跨字段约束）留在 `run` 内。不做 coercion——LLM 传错形状就报错回灌，让模型自我修正。

BaseTool 统一提供：`toDefinition()` 生成 Function Calling schema、`success()` / `error()` 统一 ToolResult 形态。run 接收 `(params, toolContext)`，toolContext 携带 projectPath 等环境信息。

**新增内置工具的流程：写工具类 → ToolManager 组装点加一行。Agent 永远不用改。**

## 4. 调度流程

```
Agent.callLLM() ←— ToolManager.getDefinitions()   # schema 列表随请求发给 LLM
LLM 返回 tool_call
Agent：requiresConfirmation(name)？→ 确认流（见 Agent 引擎文档）
Agent：execute(name, args, toolContext)             # 按名查找并执行
Agent：把 ToolResult 以 role='tool' 消息回灌上下文
```

### 4.1 结果截断与上下文组织

**现状（第五期已落地）**：

- `ToolManager.execute()` 仍是**内核层唯一的安全上限**：`100_000` 字符，不随工具的 `maxResultSizeChars` 变化。
- 截断方向由工具声明的 `truncate` 决定：`run_command` 为 `tail`，其余为 `head`。
- `RunCommandTool` 自身保留尾部 `10_000` 字符，退出信息放在末尾；超过 10K 时把完整输出落盘到
  `<workspace>/.code-agent/tool-results/<toolCallId>.log`（目录 `0700`、文件 `0600`、自动写 `.gitignore`），
  回灌消息包含相对路径。清理策略为 best-effort：每次落盘后保留最近 50 个、删除超过 7 天的文件。
- `ToolResult` 仍以字符串标记表达截断，尚未提供结构化截断元数据（原长度 / 方向 / 落盘路径）；
  UI 与测试仍解析文案。`maxResultSizeChars` 目前只作为工具自身预算声明。
- 命令层的 10K 是"工具塑形预算"，内核层的 100K 是"绝对安全上限"，两者职责不同。

**后续观察**：模型是否会主动读取/搜索落盘文件；确认有价值后再抽成内核 `ResultSink` 推广，并补齐结构化截断元数据。

## 5. 内置工具清单

| 工具 | 能力 | 只读 | 破坏性 | 出网 | 确认 | 中断 |
|------|------|------|--------|------|------|------|
| list_dir | 目录树浏览 | ✓ | | | 否 | race |
| read_file | 读文件（行号格式，支持分页） | ✓ | | | 否 | race |
| search_by_regex | 正则内容搜索 | ✓ | | | 否 | race |
| write_file | 写文件（覆盖/新建，会丢数据） | | | | **是** | race |
| edit_file | 精确替换编辑 | | | | **是** | race |
| run_command | Shell 命令执行 | | ✓ | | **是** | **self** |
| finish | 任务完成时显式结束循环 | ✓ | | | 否 | race |
| ask_user | 请求用户选择或输入（经宿主回调） | ✓ | | | 否 | **self** |
| todo_write | 维护会话任务清单（全量替换，空数组清空） | ✓ | | | 否 | race |
| web_fetch | 网页/只读接口抓取（format 转 markdown/text/html） | ✓ | | ✓ | **是** | **self** |

## 6. 关键设计决策

| 决策 | 理由 |
|------|------|
| 参数 schema 用 TypeBox 作唯一事实来源 | schema 运行时即 JSON Schema 可直接发 LLM，`Type.Static` 同源推导编译期类型；一份定义消除 schema 与参数类型的双写漂移 |
| 参数校验收敛到 BaseTool.execute，子类只实现 run | 「run 拿到的参数已校验」由基类保证；消除 9 个工具各自的参数 as 断言与重复形状校验 |
| 校验错误保留结构化英文，不做中文翻译层 | 消费者是 LLM（ToolResult 回灌）与开发者日志；结构化英文 + instancePath 更精确、省 token |
| 形状进 schema、语义留 run，不做 coercion | 类型/必填/枚举/范围由 schema 表达；trim 空白、URL 可解析性、PathGuard 越界等语义留 run；LLM 传错形状就报错回灌，让模型自我修正 |
| 工具内置在 agent-core 包内，不抽独立包 | 所有运行环境都有 Node.js；工具是 Agent 的核心能力而非可选插件；避免多一层包间依赖与构建顺序 |
| 注册组装内聚 ToolManager，Agent 零工具依赖 | Agent 只依赖 Tool 抽象；加工具/宿主注入自定义工具均不动 Agent |
| 不用装饰器 / DI 容器做注册 | 规模（个位数工具）不需要自动发现；esbuild 管线会擦除装饰器元数据；显式组装点 > 隐式魔法，与学习项目目标一致 |
| 命令非零退出码作为正常结果返回 | 退出码与输出是 LLM 需要的"观察"，标记为 error 语义不当 |
| Shell 输出上限 + 超时强杀 | 防止单次回灌撑爆上下文、防止命令挂死；与 ToolManager 出口截断职责分离：命令层限制采集量，调度层保证所有工具统一回传上限 |
| 所有文件工具经 PathGuard | 统一安全边界，路径逃逸在工具入口即被拦截 |
| 用户交互能力放 ToolContext，不经 ToolManager | 调度层不承载宿主交互语义；自定义工具注入后同样可用；未注入时工具自行降级为错误观察 |
| HTTP 工具只放行 http/https 且限长 | 挡住 `file:` / `data:` 等本地或异常协议，是网络工具唯一强制边界；校验在 I/O 之前完成 |
| 响应做「字节 + 字符」双层截断 | 5 MiB 字节上限保护内存与带宽，10000 字符上限保护上下文窗口；两级职责不同 |
| 内核统一安全上限 + 工具声明预算/方向 | 工具决定哪段内容有用（`run_command` 尾部、文件头部），内核只保证任何结果不超过绝对上限；单一上限便于审计，避免内核按工具名猜语义 |
| 收到 4xx/5xx 仍返回 success | 状态码是 LLM 需要推理的观察，与 run_command 把非零退出码当正常结果同一理由 |
| 门控等待用 `ToolContext.signal` 协作式中断 | 工具自己知道什么资源需要清理；若在 Agent 层硬切 `execute`，会留下孤儿回调与僵尸子进程 |
| 长任务工具自行收口（`abortMode='self'`） | `run_command` 能终止进程组、`web_fetch` 能中止 HTTP；外层再竞速会用通用文案覆盖精确结果 |
| 工具执行与 abort 竞速，结果标记 `interrupted` | 未自行收口的工具不能挂在长任务上；底层副作用无法回滚，只能在结果中显式标记并由 UI 提示 |
| run_command 黑名单 + 最小 env + 进程组终止 | 黑名单拦截灾难性命令；env 白名单避免泄露完整进程环境；`detached` 进程组保证孙进程一并终止 |
| PathGuard 保护 `.git` 与 `.agent` | `.git` 属版本库内部状态，读写皆禁；`.agent` 是工具维护的配置，模型需要读但不能自我改写；按符号链接真实路径判定防绕过 |
| 读后写前按 mtime/size 冲突检测 | 用户并发修改优先于模型；只对「本会话读过」的文件生效，自身写入后刷新基线，避免把自身改动误判为外部修改；冲突时中止并在错误中附行级差异 |
| plan 白名单由元数据生成 | `plan` 取 `readOnly` 工具、`build` 取全部；新增工具自动跟随元数据，避免清单漂移。白名单同时作用于 schema 暴露与执行入口 |
| todo_write 声明为只读工具 | 它只改会话清单、不碰工作区，因此按元数据自动进入 plan 白名单——"规划阶段产出的清单"正好是执行阶段的输入 |
| todo_write 全量替换而非增量 | 增量在长任务里会漂移（重复项、状态与描述不匹配）；全量提交幂等、重放安全，且 UI 可直接整体替换渲染 |
| 清单状态由 Session 派生，工具不回写会话 | 工具保持纯函数（校验 + 回显），会话状态归会话层；与「run_command 结果匹配验证命令」同构，避免工具反向依赖会话 |
| web_fetch 只做 GET 且每次确认 | 与 Claude Code / opencode 的「只读抓取 + 权限优先」一致；写请求交给 run_command |

## 7. 已知限制与非目标

- 工具串行执行，无并行调度（Agent 引擎层限制）
- run_command 暂无常驻/后台进程支持（dev server 类命令），后续迭代
- 黑名单无法穷举（`git push --force`、`git reset --hard` 等仍由确认弹窗兜底）；`run_command` 内的 Shell 写入不受 PathGuard 约束
- 无工具权限分级、无 per-project 工具开关；plan / build 白名单已接会话模式（第十期），但权限仍是工具名粒度，无参数级规则
- 自定义工具注入入口已就绪，但尚无真实使用场景验证
- ask_user 等待期间监听 `ToolContext.signal`，中断返回「用户交互已被中断」；超时仍由宿主回调负责
- `run_command` / `web_fetch` 已自行收口中断（终止进程组 / 中止 HTTP 并快速返回），其余工具仍由外层竞速；未监听信号的第三方工具可能继续在内部等待
- 进程组终止语义在 macOS / Linux 可用，Windows 不保证；落盘日志可能含密钥，依赖 `0600` 与保留策略限制暴露面
- web_fetch 不支持自定义请求头，需要鉴权的地址抓不了；无域名黑白名单、不拦截内网地址；重定向中间跳链不可见
- web_fetch 的图片等二进制内容只回显元信息（ToolResult 无附件通道），且不缓存响应

## 8. 变更记录

| 日期 | 变更 | 关联 change |
|------|------|------------|
| 2026-10-14 | 初版补录：接入标准、组装与调度流程、6 个内置工具、关键设计决策（均已落地） | `openspec/file-tools/`、本会话 shell 工具与组装点重构 |
| 2026-10-14 | PathGuard 修复：项目根在构造时归一化（realpathSync），修复符号链接形式的根路径（如 macOS /var/folders）下全部合法访问被误判为"符号链接指向项目外"的问题；新增工具层单测 `test/tools.test.ts`（29 项） | — |
| 2026-10-16 | finish 工具落地：第 7 个内置工具，LLM 显式调用结束任务循环；`@/` 别名配置统一测试导入路径 | `changes/003-finish-tool/` |
| 2026-10-21 | ask_user 工具落地：第 8 个内置工具，经 `ToolContext.requestUserInput` 向宿主请求用户选择/输入；支持单选、多选、自由文本；未接入能力时降级为错误观察 | `changes/007-ask-user-tool/` |
| 2026-10-23 | web_fetch 工具落地：第 9 个内置工具，Agent 首次具备出网能力；仅 GET、参数 url/format/timeout_ms、format 三档（turndown 转 Markdown）、5 MiB + 10000 字符双层截断、每次调用确认；设计对标 Claude Code `WebFetch` 与 opencode `webfetch` | `changes/008-web-fetch-tool/` |
| 2026-10-24 | 工具参数契约重构：引入 typebox，BaseTool 泛型化（schema 同源 + 校验收敛到 execute），9 个内置工具全量迁移，消除全部参数 as 断言；行为收紧点：run_command/web_fetch 的 timeout_ms 超上限从截断变报错、ask_user 空数组 options 从省略变报错 | `changes/009-tool-schema-typebox/` |
| 2026-12-23 | todo_write 落地：第 10 个内置工具（只读、无需确认、全量替换、两条 in_progress 报错）；plan 白名单接入会话模式，可见性 = 全部工具 ∩ 模式白名单 ∩ 权限策略 | [012-plan-build-and-todo](../../../electron-main/openspec/changes/012-plan-build-and-todo/change.md) |
| 2026-10-25 | 门控等待可中断：`ToolContext` 新增可选 `signal`（Agent 每个 run 注入）；ask_user 用该信号协作式中断等待，返回「用户交互已被中断」；运行中工具（run_command / web_fetch）暂不响应中断 | `changes/010-abortable-gates/` |
| 2026-11-08 | 结果截断收口到 `ToolManager.execute()` 出口（100KB，默认保留头部、`run_command` 保留尾部）；`ToolResult.interrupted` 标记中断的执行中结果；ContextManager 入口截断移除 | 006-engine-resilience |
| 2026-12-04 | M5 决策：工具声明预算 `maxResultSizeChars` + `truncate` 兜底；`ToolResult` 截断元数据；`run_command` 改尾部并试点落盘 `tool-results/`；把"唯一截断点"修正为"内核层唯一安全上限"（第五期实施） | 006-engine-resilience（复盘 M5） |
| 2026-12-09 | 第五期落地：元数据必填（9 工具全声明）；`ToolManager` 按 `truncate` 截断、`ToolOrchestrator` 按 `abortMode` 收口；`run_command` 黑名单 / env 白名单 / 进程组终止 / 尾部 10K + 落盘；PathGuard 保护 `.agent` 写入；plan/build 白名单生成器与过滤接口；内置工具接入 `context.signal` | [007-tool-metadata-and-safety](../../../electron-main/openspec/changes/007-tool-metadata-and-safety/change.md) |
| 2026-12-14 | 第七期冲突检测：`FileRevisionTracker` 记录 `read_file` 基线，`write_file` / `edit_file` 写前比对 mtime/size；冲突中止并附行级差异，自身写入后刷新基线 | [009-change-review-and-snapshot](../../../electron-main/openspec/changes/009-change-review-and-snapshot/change.md) |
