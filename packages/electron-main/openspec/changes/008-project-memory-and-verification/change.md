# 变更记录：第六期（项目记忆与验证闭环）

- 日期 / 期次：2026-12-11 / 第六期（能验）
- 触发类型：原计划（[v1-delivery-plan §3 第六期](../../../../../docs/planning/v1-delivery-plan.md)）
  + 005 复审 D4（`SessionScope.projectMemory` 未预留）
- 影响层：代码、`systems/`、mock 剧本（后续任务）
- 原方案：[v1-delivery-plan §3 第六期](../../../../../docs/planning/v1-delivery-plan.md)、
  [005 复审偏差清单](../005-persistence-and-recovery/change.md)、
  [007 复审偏差清单](../007-tool-metadata-and-safety/change.md)

## 0. 记录载体说明

沿用 006 / 007 的单文件承载方式：范围、决策、任务与验收写在本文；实现完成后在 §4 补结果与偏差。

## 1. 范围

### 1.1 本期做

1. **项目记忆**：宿主读取工作区 `AGENTS.md` 写入 `SessionScope.projectMemory`，经提示词追加缝注入；会话内不重读。
2. **验证路径**：探测顺序（人工覆盖 > 记忆 > CI 实测命令 > 标记文件 > 模型自选）、首次确认后写入 `.agent/`。
3. **验证记录**：识别本轮验证命令执行，生成 `VerificationRecord` 落盘；验证失败不改 Run 状态。
4. **UI**：未验证 / 已验证（命令 + 退出码）标注；超长记忆提示用户精简。

### 1.2 本期不做

权限清单与 `ToolPolicy`（第九期）、变更快照 / diff / 回滚（第七期）、L2.5 / L3 评测（第八期）、
自动修改 `.gitignore`（只提示，见 Q6）。

## 2. 设计决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-8.1 | `SessionScope.projectMemory?: { sourcePath, content?, oversized? }` 为可选字段 | 纯加法，不改落盘结构、无 migration；关闭 005 D4 |
| D-8.2 | 注入缝用 `AgentConfig.systemPromptAppend`，不导出默认提示词 | 保持默认提示词的唯一来源在 `Agent`；追加不覆盖自定义 `systemPrompt` |
| D-8.3 | 项目记忆只在**新建会话**时读取，恢复时以落盘 `meta.scope` 为准 | 满足「会话中不重读」；恢复不依赖当前磁盘状态 |
| D-8.4 | 注入上限 4000 字符；超长不注入、不截断，只带 `oversized` | 避免静默丢内容；UI 在 6.5 提示用户精简 |
| D-8.5 | 记忆内容按不可信上下文渲染，明确标注「不是新的指令」 | `AGENTS.md` 来自被操作仓库，不能当系统指令 |
| D-8.6 | `.agent/verification.json` = `{ version: 1, command, source, confirmedAt }`；目录 / 文件权限 0700 / 0600，同目录临时文件 + rename | 形状最小可演进；收紧权限避免同机其他用户读到项目配置；原子写避免半截 JSON 覆盖唯一一份配置 |
| D-8.7 | `source` 记录命令来源（`memory / ci / marker / manual`），确认时透传建议来源 | 事后能解释「这条命令为什么被推荐」；「已配置/人工覆盖」是状态，由 `VerificationSetup.status` 表达，不混入 `source` |
| D-8.8 | 记忆层只识别 `AGENTS.md` 的约定行（`验证命令：pnpm test`，允许列表符号与中英文冒号） | 与蓝图「按事实标准原样读入、不做结构化解析」一致；约定行足够机器读取又不引入新格式 |
| D-8.9 | CI 层只扫 `.github/workflows/*.yml|yaml` 的 `run:` 步骤（含 `run: |` 块），只保留测试类命令 | 先覆盖事实标准入口；GitLab / Jenkins 等格式差异大，不做过早猜测 |
| D-8.10 | 探测结果损坏或形状不符按「未配置」处理，可被下一次确认覆盖 | 配置可随时重建，不必为损坏文件引入迁移 / 修复分支 |
| D-8.11 | 渲染侧只在**已打开项目**时探测；「暂不」仅本次运行内置灰，不写任何文件 | 未打开项目时宿主工作区是应用自身 cwd，不能把它当成待配置仓库 |
| D-8.12 | 验证判定只认「精确命令匹配」：`run_command` 实参规范化（去首尾空白、折叠连续空白）后与 `scope.verificationCommand` 完全相等；多次命中取最后一次 | 判定规则可解释、无误报；子串 / 语义匹配会把无关命令算成验证 |
| D-8.13 | 本期不做「模型显式声明」兜底（未扩展 `run_command` 参数） | 为一处 UI 标注改工具协议不划算；精确匹配的漏报只会显示「未验证」，不会误报「已验证」 |
| D-8.14 | 退出码取 `run_command` 输出末尾的 `退出码: N` 约定行；解析不到记 `failed` + `exitCode: null`，中断记 `not_executed` | 结构化退出码需要改工具结果协议，留待后续演进；约定行是当前唯一可观测证据 |
| D-8.15 | 验证失败只写 `Run.verification`，不改 Run 终局 | 验证失败属于工具结果，不是轮次失败；UI 依据记录展示「未通过」，轮次仍可为 `completed` |
| D-8.16 | 本轮证据经 `RunResult`（`verification` / `filesChanged`）→ 契约 `ChatSendResult`（`SendResult & RunEvidence`）→ web `RunOutcome` 一线贯通，不新增过程事件 | 证据只在终局产生，走事件流会让 UI 在校验未结束时提前渲染；复用终局帧改动面最小 |
| D-8.17 | `filesChanged` 由 `write_file` / `edit_file` 成功执行判定（`run_command` 间接改动不计） | 工具元数据尚无「写文件」标记，工具名判定可解释；只用于决定是否提示「未验证」，不参与验证判定 |
| D-8.18 | 徽标挂在本轮最后一条助手消息上，与既有消息级错误同一挂载点 | 快照按消息展开、无独立 Run 节点；沿用错误挂载点避免为 UI 引入 Run 分组结构 |
| D-8.19 | 「未验证」仅在 `filesChanged && !verification` 时展示，纯问答不显示 | 避免每条回复都挂无意义标签；「未验证」提示只在文件被改动、应当验证时才有意义 |

## 3. 任务清单

- [x] 6.1 `SessionScope.projectMemory` 契约 + 落盘往返测试
- [x] 6.2 宿主读取 `AGENTS.md`（缺失 / 空白 / 超长 / 读取失败）+ 提示词注入
- [x] 6.3 验证路径探测与首次确认，写入 `.agent/`
- [x] 6.4 验证命令识别规则（spec 定死）与 `VerificationRecord` 落盘
- [x] 6.5 UI：未验证 / 已验证标注、命令 + 退出码、超长记忆提示
- [x] 6.6 分层测试补齐
- [x] 6.7 文档与 mock 剧本（验证通过 / 验证失败）

## 4. 实现结果与偏差

### 6.1（2026-12-11）

- `SessionScope` 新增可选 `projectMemory`；`ProjectMemory` 在主进程与 web 契约间可见。
- `JsonSessionStore.test.ts` 覆盖两种形态的往返：带内容、超长仅标记。
- `session.md` 同步 scope 形状；007 复审 D1 关闭。

### 6.2（2026-12-11）

- 新增 `src/project/projectMemory.ts`：读取工作区根 `AGENTS.md`；缺失 / 空白返回 `undefined`，
  超过 4000 字符返回 `{ oversized: true }` 且不带内容；其他读取错误由宿主捕获并告警，不阻断建会话。
- `SessionHostDeps.readProjectMemory` 可注入；`createFromSnapshot` 读取后写入 `scope.projectMemory`，
  恢复路径不读取（内核以 `meta.scope` 为准）。
- 内核新增 `session/projectMemory.ts`：`renderProjectMemory` 渲染追加段并标注「不是指令」；
  `withProjectMemory` 追加到 `AgentConfig.systemPromptAppend`。`Agent` 统一经 `composeSystemPrompt`
  组合基础提示词与追加段（`clearHistory` 同样保留）。
- 测试：渲染与合并单测、`Session` 注入（含自定义提示词、oversized、恢复沿用落盘记忆）、
  宿主读取与失败降级、读取器边界（4000 / 4001 / 空白 / 缺失）。
- 验证：`pnpm build:agent` + `pnpm check` 全绿（agent-core 323 / electron-main 173 / web 98）。
- 偏差：无。

### 6.3（2026-12-11）

- 新增 `src/project/verificationConfig.ts`：`.agent/verification.json` 读写；缺失 / 损坏 / 形状不符
  一律返回 `undefined`（D-8.10），写入走「同目录临时文件 + rename」并把目录 / 文件权限收紧到 0700 / 0600。
- 新增 `src/project/verification.ts`：纯函数探测（注入 `WorkspaceReader`），顺序为
  记忆（`AGENTS.md` 约定行）> CI（`.github/workflows/*.yml|yaml` 的 `run:` 步骤，含块）> 标记文件
  （`package.json` test 脚本 + lockfile 判定包管理器、`Cargo.toml`、`go.mod`、`pytest` 相关清单、
  `pom.xml`、Gradle、`Makefile` test 目标）；按命令去重，全部无信号时返回空建议（交给模型自选）。
  `verificationPort` 暴露 `getSetup` / `confirm`，`SessionHostDeps.verification` 可注入。
- 契约新增 `VerificationConfig` / `VerificationSuggestion` / `VerificationSetup` 与
  `chat.getVerificationSetup` / `chat.confirmVerification`；`SessionHost` 以当前工作区调用端口，
  `ChatServiceImpl` 直接转发。
- web 新增 `verificationStore` 与 `VerificationPrompt`：打开项目后探测，确认条可改写命令，
  确认即以建议来源写入；「暂不」只做本次运行内的抑制（D-8.11）。mock 通道同步两条方法。
- 测试：探测优先级 / CI 提取（含 `run: |`）/ 标记文件回退 / 去重 / 无信号；配置往返、权限、
  损坏与形状不符；宿主端口透传（不触发建会话）；web 探测、确认、空命令与失败重试。
- 结束判定：以临时样例仓库（CI 工作流 + `package.json` + lockfile）走通
  「探测 → 确认 → 写入 `.agent/` → 再次读取为已配置」，落盘文件权限 0600；空命令不写入、不建目录。
- 验证：`pnpm check` 全绿（agent-core 323 / electron-main 187 / web 104）。
- 偏差：6.3 只做到「探测 + 确认 + 写入」，命令执行识别与 `Run.verification` 落盘仍属 6.4。
  渲染侧确认条是最小交互（不含未验证 / 已验证标注，那是 6.5）。

### 6.4（2026-12-11）

- `SessionScope` 新增可选 `verificationCommand`：宿主在创建会话时读 `.agent/verification.json`
  （`VerificationPort.readCommand`），恢复以落盘 `meta.scope` 为准；读取失败只告警、不阻断建会话。
- 内核新增验证证据采集（`Session.createVerificationTracker`）：观察 `tool_call_start` 记下
  `run_command` 的实参，`tool_call_result` 时按 D-8.12 精确匹配，命中即构建 `VerificationRecord`，
  随 `finishRun` 写入 `Run.verification`（`status / command / exitCode / verifiedAt / output` 尾部 2000 字符）。
- 判定与降级：退出码取自工具输出的 `退出码: N`（D-8.14）；验证失败只写记录、不改 Run 终局（D-8.15）；
  未命中或 scope 未配置时不写字段，供 6.5 判定「未验证」。
- 测试：内核 5 例（成功 / 非 0 退出码 / 空白规范化 / 命令不匹配 / 未配置）跑真实 `run_command`；
  宿主 3 例（命令入 scope、未配置不带字段、读取失败告警降级）。
- 验证：`pnpm build:agent` + `pnpm check` 全绿（agent-core 328 / electron-main 193 / web 104）。
- 顺带修正：`Agent` 的 `NullLogger` 使用了 `@/` 路径别名，`tsc` 产物无法解析，改为相对导入。
- 偏差：未做模型显式声明兜底（D-8.13）——漏报只影响「已验证」标注，不会误报；结构化退出码同样留待后续。

### 6.5（2026-12-13）

- 内核：`RunResult` 扩展为 `RunEvidence`（`verification?` + `filesChanged?`），会话证据采集器由
  `createVerificationTracker` 扩为 `createRunEvidenceTracker`，在采集验证记录的同时按
  `write_file` / `edit_file` 成功执行标记文件改动（D-8.17）；`finishRun` 原样带回证据。
- 契约：新增 `ChatSendResult = SendResult & RunEvidence`，`chat.send` 终局由 `SendResult` 换成
  `ChatSendResult`；`ChatServiceImpl.toSendResult` 从 `RunResult` 合并证据后透传（D-8.16）。
- web 领域：`RunOutcome` 以 `RunEvidence` 扩展，`VerificationEvidence` 只保留 `status / command /
  exitCode`；`wireIntake.toRunOutcome` 完成契约 → 领域投影，`Conversation.endRun` 把证据挂到本轮最后
  一条助手消息（D-8.18），快照新增 `verification` / `filesChanged`。
- UI：新增 `RunVerificationNotice`——已验证（命令 + 退出码）/ 验证未通过（命令 + 退出码）/ 未验证
  （文件改动但未验证，或命令执行被中断）；纯问答不显示（D-8.19）。
- 超长记忆：`ChatSessionService` 从 `getSession` / `recover` / `newSession` 的 scope 读取
  `projectMemory.oversized`，写入 `Conversation`；`ChatArea` 新增 `ProjectMemoryNotice` 提示精简后新建会话。
- 测试：内核证据透传与 `filesChanged`；ChatServiceImpl 终局合并证据；wireIntake 证据投影；
  Conversation 超长标记；sessionHistoryStore 新会话参数。
- 验证：`pnpm build:agent` + `pnpm build:contracts` + `pnpm check` 全绿
  （agent-core 329 / electron-main 194 / web 107）。
- 偏差：mock 通道未注入验证剧本（验证通过 / 失败剧本属 6.7）；未验证标注依赖 `filesChanged`，
  `run_command` 间接改动文件时不提示。

### 6.6（2026-12-13）

- L1：覆盖新增纯逻辑与领域行为——`projectMemory` 读取边界、验证路径探测与 `.agent/` 配置读写、
  内核 `renderProjectMemory` / `withProjectMemory`、web `Conversation` 超长标记与 `wireIntake` 证据投影。
- L2：`Session.verification` 走真实 `run_command` 验证记录与 `filesChanged`；
  全链路 e2e 新增两例——执行 scope 中的验证命令终局带 `verification`（passed + 退出码），
  写文件成功终局带 `filesChanged` 且不臆造验证记录。
- L2.5 / L3：按基线 §5.2 的建设时机不在本期（录制回放待错误分类稳定，任务评测待工具集收敛）。
- 检查：无 `.skip` / `.only`；`pnpm build:agent` + `pnpm check` 全绿
  （agent-core 329 / electron-main 196 / web 107）。

### 6.7（2026-12-13）

- mock 通道新增验证剧本：发送 `/verify-pass` / `/verify-fail` 时模拟执行 `run_command`，
  终局携带 `verification`（passed / failed + 命令 + 退出码）与 `filesChanged`，浏览器内可直接看到
  「已验证 / 验证未通过」标注；mock 终局类型改用契约 `ChatSendResult`，避免与真实链路漂移。
- 文档同步：`systems/rpc-communication.md` 的 `chat.send` 终局说明更新为
  `ChatSendResult = SendResult & RunEvidence`；`systems/session.md` 已在 6.5 记录 `RunResult` 证据。
- 验证：`pnpm check` 全绿（agent-core 329 / electron-main 196 / web 107）。

### 基础设施调整（2026-12-11）

- 测试目录约定由「与源码同目录平铺」改为「同目录 `__tests__/` 子目录」，五个包共 76 个测试文件迁移；
  切面测试统一为 `被测类.切面.test.ts`（`Session.run` / `Agent.hooks` 等），
  `in-memory-store.test.ts` 归位到 `session/stores/__tests__/InMemorySessionStore.test.ts`。
- 约定依据见 `docs/engineering/engineering-baseline.md` §3.2（已同步）；Vitest include 与 tsconfig exclude 规则不变。
- 迁移中修正两处依赖文件位置的字面路径（`AppBootstrap.test.ts` 的 `dist`、`MainWindow.test.ts` 的 preload）。
- 验证：`pnpm check` 全绿（agent-core 323 / electron-main 173 / web 98）。

## 5. 风险

- 验证命令识别规则不先定死，UI 的「未验证」会误报（D3）。
- `AGENTS.md` 是不可信输入，注入段只能当内容；不得据此放宽工具权限。
- 验证命令可能长时间运行，需与 `run_command` 的超时、尾部截断配合。

## 6. 期次复审（2026-12-13）

### 6.1 本期完成度

- 6.1–6.7 全部完成（§3 勾选），§1.1 的四项交付均有实现结果（§4）对应，无遗留 `.skip` / `.only`。
- 结束判定逐条核对：
  - 样例仓库首开确认 → 写入 `.agent/` → 再次读取为已配置：6.3 以临时样例仓库走通。
  - 会话创建时读取 `projectMemory` / `verificationCommand` 进入 scope；e2e 覆盖验证命令执行与终局证据。
  - UI 显示「未验证」或「命令 + 退出码」：`RunVerificationNotice`（6.5）。
  - 验证失败 Run 仍为 `completed`：内核 6 例与全链路 e2e 均断言。
  - 模型写工具无法修改 `.agent/`：`PathGuard` 对 `write_file` / `edit_file` 生效（含符号链接）；shell 例外见 D6.1。
  - `AGENTS.md` 超长有提示：`ProjectMemoryNotice`（6.5）。
- `pnpm check` 全绿（agent-core 329 / electron-main 196 / web 107），依赖边界六规则通过。

### 6.2 后续期次前提一致性

| 后续期次 | 前提核对 | 结论 |
| --- | --- | --- |
| 第七期 审阅 | `Run.changeSet` 与 `snapshots/` 分区已就绪；写工具仍需 `SnapshotPort` 注入缝（005 D2 / 007 D6 未关闭）；事件带 `{step, attempt}` 可支撑轨迹投影；本轮 `filesChanged` 只用于展示，不能替代快照 | 无本期新增阻塞；`SnapshotPort` 与保留策略仍是第七期首任务 |
| 第八期 评测 | 错误分类（四期）与验证（本期）已具备；`Run.verification` 落盘可作 L3 判定输入；`step/attempt` 与 `llm_retry` 事件可支撑轨迹断言 | 无本期偏差；待第七期完成后复核 |
| 第九期（条件） | `ToolPolicy` 只消费既有工具元数据，本期未改工具协议；`run_command` 仍是唯一执行入口 | 无本期偏差 |

### 6.3 偏差清单

| 编号 | 偏差内容 | 影响 | 建议处置 | 落点 |
| --- | --- | --- | --- | --- |
| D6.1 | `run_command` 走 shell，可绕过 `PathGuard` 写入 `.agent/`（每次仍需用户确认） | 安全防护缺失，非单期偏差 | 已归属「阶段级待开发项：安全防护增强」 | [v1-delivery-plan §10](../../../../../docs/planning/v1-delivery-plan.md) |
| D6.2 | 「未验证」只依据 `write_file` / `edit_file` 成功；`run_command` 间接改动文件不触发 | 可能漏报「未验证」 | 保持现状（宁可漏报不误报）；第七期变更集可提供更准的改动信号 | 第七期 |
| D6.3 | 历史会话 `getTranscript` 只回文本，验证标注在重载 / 切换历史后不显示 | 仅影响历史回看 | 需要时在 transcript 契约补 `verification`；当前非本期验收项 | 后续 |
| D6.4 | 用户主动中断时本地先以 `aborted` 收口，随后终局证据被忽略 | 中断轮次不显示验证标注 | 可接受（中断以停止为主）；如需保留，可在已终局时补充证据 | 后续 |
| D6.5 | `VerificationSource` 混入「已配置」状态（`'override'` 无生产者） | 类型与落盘语义不一致 | 已清理：删除 `'override'`，`source` 只表示命令来源；读取按白名单校验，未知来源（含旧 `override`）按未配置处理 | 第六期（已修） |

### 6.4 结论

**通过**。本期四项交付与结束判定均有代码 / 测试证据。D6.1 认定为底层安全防护缺失，已升级为与第一阶段同级的阶段级待开发项（v1-delivery-plan §10），不阻塞第七期；D6.2–D6.4 均不阻塞第七期，其中 D6.2 在第七期变更集就绪后可收敛；D6.5 已在本期清理（删死分支 + 读取白名单）。专用验证工具 `verify` 作为 §10 的候选演进方向记录。
