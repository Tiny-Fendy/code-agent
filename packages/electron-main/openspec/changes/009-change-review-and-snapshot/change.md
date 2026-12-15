# 变更记录：第七期（变更审阅：能审）

- 日期 / 期次：2026-12-14 / 第七期（能审）
- 触发类型：原计划（[v1-delivery-plan §2 第七期](../../../../../docs/planning/v1-delivery-plan.md)）
- 影响层：代码、`systems/`、mock 剧本
- 原方案：[v1-delivery-plan §2 第七期](../../../../../docs/planning/v1-delivery-plan.md)、
  [第六期复审](../008-project-memory-and-verification/change.md)（`SnapshotPort` / 保留策略前置缺口）

## 0. 记录载体说明

沿用 006–008 的单文件承载方式：范围、决策、任务与验收写在本文；实现完成后在 §4 补结果与偏差。

## 1. 范围

### 1.1 本期做

1. **快照**：写工具执行前，由宿主经 `SnapshotPort` 把原内容备份到 `sessions/<id>/snapshots/<runId>/<相对路径>`；
   `Run.changeSet = { snapshotId, files }` 落盘。
2. **冲突检测**：写前校验文件 mtime（必要时辅以内容 hash），发现用户并发修改则中止并展示差异，不自动覆盖。
3. **diff**：逐文件列出本轮变更与文本 diff，提供只读 RPC。
4. **回滚**：单文件 / 全部回滚，复用快照恢复；不设「接受 / 拒绝」。
5. **Web 变更面板**：并入「Run 详情」抽屉，Tab「变更」；高风险命令标注「不可回滚」。
6. **观测线**：`TraceEntry` / `RunTraceSink` / `trace.jsonl` / `chat.getRunTrace` / 日志轮转。
   **按用户 2026-12-14 决定拆为 7.8 单独一批**，不阻塞 7.1–7.7。

### 1.2 本期不做

- 「标记已阅」与「已阅」状态（Q3 已定）。
- 「接受 / 拒绝」pending 语义：改动早已落盘，pending 会误导。
- 跨会话 / 跨工作区的变更合并。
- 自动修改 `.gitignore`、提交到 Git。

## 2. 设计决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-9.1 | 内核只在 `session/ports.ts` 声明 `SnapshotPort`，不碰 fs；宿主实现落盘与保留 | 与 `SessionStore` / `VerificationPort` 一致，保持内核零 IO |
| D-9.2 | 快照布局 `sessions/<id>/snapshots/<runId>/<相对路径>`，`snapshotId` 直接复用 `runId` | 一轮一目录，`changeSet` 与目录一一对应，回滚无需额外索引 |
| D-9.3 | 同一文件在一轮内只保留「写前首份」；跨轮各留一份 | 回滚目标是「本轮开始前」，同轮多次写不应把中间态当回滚点 |
| D-9.4 | 保留策略：按会话保留最近 **3 个 Run**；新 Run 开始时清理更早目录；启动补一次清理；清理失败只记日志 | 避免 `snapshots/` 无限增长；异常退出残留由启动清理兜底 |
| D-9.5 | 冲突检测以 mtime 为主，内容 hash 为辅；冲突即中止，不自动覆盖 | 用户并发修改优先于模型改动，避免静默丢工作 |
| D-9.6 | 不设「接受 / 拒绝」与「标记已阅」 | 改动已落盘，用 pending 语义会误导；审阅是「看 + 可选回滚」 |
| D-9.7 | 高风险命令的「不可回滚」提示复用第五期黑名单判定 | 不新增一套危险命令规则 |
| D-9.8 | 观测线拆为 7.8 单独一批 | 体量接近主体且相对独立，拆分后 7.1–7.7 可先交付 |
| D-9.9 | 回滚作用于已落盘快照，历史 Run（保留窗口内）同样可回滚 | 快照在磁盘上，不依赖内存会话状态 |
| D-9.10 | 轨迹只做观测：崩溃在读取时推导，不改写 RunRecord、不参与恢复 | 恢复语义已由 §5 定案，混入观测会引入第二套真相 |
| D-9.11 | 日志同步追加、按天分文件、单文件 5MB 分片 | Logger 接口同步，异步队列会增加退出丢日志风险；分片避免单文件无限增长 |

## 3. 任务清单

- [x] 7.1 变更包 + `SnapshotPort` 契约 + `Run.changeSet` 往返确认 + 保留策略文档
- [x] 7.2 宿主快照实现：写前备份 / 同文件多版本 / 保留 3 个 Run / 启动清理
- [x] 7.3 冲突检测：写前 mtime（必要时 hash），冲突中止并展示差异
- [x] 7.4 diff 数据结构 + 只读 RPC（`chat.getRunDiff`）
- [x] 7.5 回滚：单文件 / 全部回滚（`chat.rollbackRun`）
- [x] 7.6 Web 变更面板 + Run 详情抽屉 + 高风险「不可回滚」提示
- [x] 7.7 第七期分层测试补齐
- [x] 7.8 观测线（单独一批）：`TraceEntry` / `trace.jsonl` / `getRunTrace` / 日志轮转
- [x] 7.9 文档与 mock 剧本（变更 / 回滚 / 冲突）
- [x] 7.10 终局 runId 贯通：前端按宿主 runId 读取差异 / 轨迹与回滚（§5.1）
- [x] 7.11 高危命令「不可回滚」提示：工具元数据贯通到确认卡片

## 4. 实现结果与偏差

### 7.1（2026-12-14）

- 新增变更包本文；`SnapshotPort` 在 `agent-core/src/session/ports.ts` 声明并加入 `SessionPorts.snapshot?`。
- `Run.changeSet` 落盘 / 加载此前已透传（`JsonSessionStore.withRunExtras` / `finalizeRun`），
  `JsonSessionStore.test.ts` 已有往返断言，本次不重复实现。
- `storage.md` 补快照子布局与保留策略。
- 偏差：`SnapshotPort` 暂无调用方，由 7.2 接线；契约先行，避免与实现耦合。

### 7.2（2026-12-14）

- 新增 `src/store/snapshot.ts`：`WorkspaceSnapshot` 实现 `SnapshotPort`——`begin` 建 Run 目录并在建目录前
  清理更早的 Run（保留 2 个旧目录，加当前共 3 个）；`capture` 备份写前内容，新建文件不落备份，
  同轮同文件首份优先，越界路径静默跳过。`cleanupAllSnapshots` 供启动补清理。
- 内核接线：`Session.beginSnapshot` 在 header 落盘后初始化快照；`createRunEvidenceTracker` 改为异步
  `observe`，在 `tool_call_start` 时 `await capture`（早于工具执行），写入成功后把文件计入
  `changeSet.files`；备份失败的文件不计入变更集，避免回滚误删。`RunEvidence` 新增 `changeSet?`，
  `finishRun` 随 `RunRecord` 落盘，并经 `RunResult` 自动进入 `ChatSendResult`。
- 宿主：`SessionHostDeps.snapshot` 为「按工作区构造」的工厂，`buildOptions` 注入；
  组合根 `registerServices` 装配 `WorkspaceSnapshot` 并在启动时 `cleanupAllSnapshots`。
- 测试：内核 5 例（备份早于写入、写入失败不产生变更集、初始化失败不阻断、备份失败剔除、无端口兼容）；
  宿主 8 例（目录建立、嵌套备份、新建不落盘、首份优先、越界拒绝、新 Run 保留 3 个、启动清理、目录缺失）。
- 偏差：`changeSet` 已落盘并经终局帧返回，但 web 尚未消费（diff / 回滚属 7.4–7.6）。

### 7.3（2026-12-14）

- 新增 `tools/support/FileRevisionTracker.ts`：`read_file` 全量读取后登记 `mtime/size`（小文件保留内容），
  `write_file` / `edit_file` 写前比对；不一致即中止并在错误中附「读取时 vs 当前」的行级差异。
  自身写入成功后刷新基线，避免连续编辑被误判为外部修改；无基线（未读过）不拦截。
- `ToolManager` 持有一个共享 tracker 注入读 / 写 / 编辑三个工具；跨工具共享，跨会话隔离（随 Agent 生命周期）。
- 判定口径：mtime 或 size 变化即冲突；内容 hash 暂未启用（mtime+size 已覆盖同毫秒内改长度的常见场景，hash 留作后续）。
- 测试：tracker 5 例（无变化 / 修改 / 删除 / 无基线 / 自身写入刷新）；工具层 4 例（read→外部改→write 拦截并含差异、
  edit 拦截、自身连续写不误报、新文件不受影响）。
- 偏差：`run_command` 间接改文件不会刷新基线，可能对后续写产生一次误报；与 D6.2 同源，待安全增强 / 变更集收敛。

### 7.4（2026-12-14）

- 契约新增 `FileDiffStatus` / `FileDiff` / `RunDiff`（`contracts/session`）与 `chat.getRunDiff(sessionId, runId)`：
  只读，无变更集时返回空 `files`。
- 新增 `store/runDiff.ts`：`WorkspaceRunDiff` 以 `Run.changeSet` 为索引，快照目录为「变更前」、
  工作区当前为「变更后」；行级 LCS 差异只输出变化点与 3 行上下文，标记 `added / modified / deleted`，
  二进制标 `binary`、超 1MB 或超 1200 行标 `truncated`；路径越界拒绝。
- 宿主链路：`SessionHostDeps.runDiff` 按工作区构造，`SessionHost.getRunDiff` 先读落盘 `changeSet` 再转交；
  `ChatServiceImpl` 转发；组合根装配 `WorkspaceRunDiff`；mock 通道返回演示差异。
- 测试：8 例（修改 / 新增 / 删除 / 二进制 / 过大 / 空列表 / 相同内容无差异 / 上下文保留）。
- 偏差：web 尚未接面板（7.6）；`diff` 为简化行级差异，不含标准 hunk 头。

### 7.5（2026-12-14）

- 契约新增 `RollbackFileResult` / `RollbackResult` 与 `chat.rollbackRun(sessionId, runId, files?)`：
  `files` 缺省或为空表示全部；只处理 `Run.changeSet.files` 内的路径。
- 新增 `store/rollback.ts`：`WorkspaceRollback` 有写前快照则恢复原内容，无快照（新建）则删除；
  不在变更集内或路径越界返回 `skipped`，单文件失败只记日志并跳过，不影响其余文件。
- 宿主链路：`SessionHostDeps.rollback` 按工作区构造，`SessionHost.rollbackRun` 读落盘 `changeSet` 后转交；
  `ChatServiceImpl` 转发；组合根装配；mock 返回演示结果。
- 测试：6 例（修改恢复 / 新建删除 / 删除恢复 / 指定单文件 / 变更集外跳过 / 缺省全部）。
- 偏差：回滚不校验「当前内容是否仍等于本轮结果」，用户在本轮之后的手改会被覆盖；UI 需以「回滚会覆盖当前文件」提示（7.6）。

### 7.6（2026-12-14）

- 领域：`RunEvidence` 新增 `changeSet` 投影，`Message` 挂载 `runId` / `changeSet`；`wireIntake` 只保留
  `snapshotId + files`，空文件列表视为无变更。
- 新增 `runDetailStore`：`openRun` 按当前会话读取差异，`rollback(paths?)` 调 `chat.rollbackRun` 后自动刷新。
- 新增 `RunDetailDrawer`：抽屉含「变更 / 运行」两页签；变更页逐文件展示状态、路径、diff、
  二进制 / 截断标记，提供「回滚此文件」「全部回滚」；两者都经 `Modal.confirm` 明确提示
  「会覆盖本轮之后的所有改动，且不可撤销」。运行页签留白给 7.8。
- 助手消息在存在 `changeSet` 时显示「查看变更（N）」入口；`ChatArea` 挂载抽屉。
- 测试：`runDetailStore` 4 例（打开加载 / 读取失败 / 回滚后刷新 / 回滚失败）；`wireIntake` 新增 2 例
  （变更集投影并带 runId、空变更集不提供入口）。
- 偏差：运行页签为占位；UI 未做「高风险命令不可回滚」的单独提示，当前统一按「回滚覆盖」提示处理（7.11 已补）。

### 7.7（2026-12-15）

- L1：快照适配 8 例、内核证据 5 例、冲突 tracker 5 例 + 工具 4 例、diff 8 例、回滚 6 例、
  web 领域投影与 store 6 例（均已随各任务落地）。
- L2 全链路（`chatPipeline.e2e.test.ts`）：新增「写入 → `changeSet` → `getRunDiff` → `rollback` 还原」，
  真实验证快照落盘、终局透传、差异读取与回滚后文件内容恢复。
- **e2e 暴露并修复一个真实缺口**：`ChatServiceImpl.evidenceOf` 未透传 `changeSet`，导致落盘有、终局帧没有；
  已补齐，UI 才能拿到「查看变更」入口。
- 结束判定：`pnpm check` 全绿（agent-core 343 / electron-main 220 / web 113），依赖边界 6 条通过；
  无 `.skip` / `.only`。
- 偏差：L2.5 / L3 按基线 §5.2 不在本期。

### 7.8（2026-12-15）

- 内核投影：新增 `agent-core/src/session/trace.ts`——`TraceEntry`（`run_start / step / retry / compact /
  tool_start / tool_confirm / tool_end / end`）、`RunTraceSink` 端口与有状态的 `TraceProjector`。
  投影丢弃 `text_delta` / `tool_call_delta`，工具参数与结果正文只保留成功 / 中断 / 字符数，
  工具耗时由 `tool_start → tool_end` 在投影器内计算；`SessionPorts.trace?` 接入，写入失败只 warn、不阻断本轮。
- 宿主落盘：新增 `src/store/trace.ts`——`RunTraceWriter` 按 Run 文件串行追加
  `runs/<runId>.trace.jsonl`，`run_start / step / tool_end / end` 边界 fsync；新 Run 开始与启动时各清理一次，
  按会话保留 50 个 Run（只删轨迹，不删 Run 记录）。
- 读取与崩溃推导：`WorkspaceRunTrace` 逐行解析（损坏半行跳过），以 Run 记录优先判定：
  有 `outcome` → `complete`；无 `outcome` 且无 `end` → `crashed`；无文件 → `missing`；
  超过 200 条只返回尾部并标记 `truncated`。
- RPC / 宿主链路：契约新增 `TraceEntry` re-export、`RunTrace` / `RunTraceStatus` 与
  `chat.getRunTrace(sessionId, runId)`；`SessionHostDeps.traceSink / runTrace` 注入，
  `ChatServiceImpl` 转发，组合根装配 writer / reader；mock 通道返回演示轨迹（`crashed` 可按 runId 触发）。
- Web：`runDetailStore` 同时加载差异与轨迹（互不阻塞），`RunDetailDrawer` 运行页签按条目类型展示
  Step / 重试 / 压缩 / 工具 / 终局，`crashed` 显示「未正常结束」提示，`truncated` 提示仅显示最近 200 条。
- 日志：新增 `JsonlLogger`（控制台 + 文件由 `TeeLogger` 组合，`createAppLogger` 在 `AppBootstrap` 启动时装配）：
  `logs/app-YYYYMMDD.jsonl`，单文件 5MB 切分片，按 7 天 / 15MB 清理；敏感键与形似密钥文本脱敏。
- 测试：内核轨迹 3 例（投影与正文剔除、端口异常不阻断、无端口兼容）；宿主轨迹 8 例
  （追加顺序、complete / crashed / missing、损坏行、200 条上限、50 Run 保留、启动清理）；
  日志 6 例（格式、级别、脱敏、分片、天数与总大小清理）；宿主 / RPC 3 例（读取透传、未装配 missing、端口注入）；
  web store 5 例（轨迹加载、轨迹失败不影响变更）；L2 e2e 1 例（写入 → 终局 → `getRunTrace`，
  断言不含正文与工具参数）。
- 偏差：`workspace` 对轨迹无意义，`SessionHostDeps.runTrace` 直接注入读取器，未沿用 `runDiff` 的
  「按工作区构造」工厂；日志不记录工具参数与正文，调试需要原文时须显式打开工具自身的诊断输出。

### 7.9（2026-12-15）

- mock 剧本（`web/src/infrastructure/bridge/mock.ts`）：
  - `/change`：write_file 成功 → 终局 `filesChanged + changeSet`（`src/demo.ts`、`docs/usage.md`），
    `chat.getRunDiff` 返回与变更集一一对应的两条差异，可逐文件回滚。
  - `/conflict`：read_file 成功 → write_file `success:false`，错误正文复用内核 `formatConflict` 的文案与
    「读取时 vs 当前」行级差异；本轮不产生 `changeSet`，UI 上只有失败工具卡。
- 差异状态由常量改为按轮重置的 `mockRunDiffs`：每次 `chat.send` 重置（`/change` 换成两份文件），
  `chat.rollbackRun` 按回滚路径收缩（缺省或空数组视为全部）。回滚后 `runDetailStore` 自动刷新，
  能看到剩余文件或「本轮没有文件变更」，与真实「回滚即无差异」一致。
- 文档：`packages/web/Agent.md` 的 mock 发送口令补 `/change`、`/conflict`；本期任务清单勾选 7.9。
- 偏差：剧本是调试数据，未新增自动化测试（变更面板与回滚行为已由 7.6 / 7.8 的 store 与领域测试覆盖）；
  mock 的 `chat.getRunDiff / rollbackRun` 不校验 runId，无法在浏览器里暴露「前端 runId 与宿主 runId
  不是同一个」这一链路事实（见 §5 待办）。

### 7.10（2026-12-15）

- 契约：`ChatSendResult = SendResult & RunEvidence & { runId: string }`——终局必带宿主 Run id。
- 宿主：`ChatServiceImpl.evidenceOf` 带出 `result.runId`，completed / llmFailed / aborted 三态一致。
- Web：领域 `RunEvidence` 新增 `hostRunId`，`toRunOutcome` 从终局投影；`Conversation.endRun` 优先用它作为
  `Message.runId`。前端 `beginRun` 的 id 只留在本地事件路由，不再冒充宿主 id。
- mock：每轮生成 `mock-run-<n>` 随终局返回（各剧本一致），与真实链路同形。
- 测试：web 新增「终局带回宿主 runId」1 例，变更集用例改为断言宿主 id；宿主 `ChatServiceImpl` 三态终局断言补 `runId`；
  L2 e2e 的差异与轨迹改为从终局 `runId` 读取（不再借 store 里的记录），并断言与落盘 `Run.runId` 一致。
- 结束判定：`pnpm check` 全绿（agent-core 346 / electron-main 238 / web 115），依赖边界 6 条通过。

### 7.11（2026-12-15）

补齐 §3 第 5 条与计划结束判定的「高风险命令标注不可回滚」——7.6 当时只统一按「回滚会覆盖」提示。

- 内核：`ToolManager.isDestructive(name)` 暴露工具元数据（与 `requiresConfirmation` 同口径：未注册或白名单外按 false）；
  `ToolEventBuilder` 接收 `destructive`，`tool_call_confirm` / `tool_call_start` 的 data 在为真时带 `destructive: true`
  （缺省不写键，事件形状保持最小）。
- Web：领域 `ToolCallPart` 持有 `destructive`（一旦为真即粘住，start / confirm 谁先到都能展示），
  快照透出；`wireIntake` 投影事件标记；确认卡片在「等待确认 / 执行中」显示
  「此操作无法通过回滚撤销」告警（复述命令副作用不在快照范围）。
- mock：新增 `/danger`（`rm -rf dist` 确认流，带 `destructive`），可在浏览器里验证提示与拒绝分支。
- 测试：内核 2 例（destructive 带标记 / 普通工具不带）；web 2 例（投影标记 / 无标记不误报）；mock 无断言（调试数据）。
- 偏差：只标注「不可回滚」，不阻止执行——命令风险仍由第五期黑名单兜底；变更面板不按文件标注风险，
  因为命令副作用无法落到具体文件。

## 5. 遗留待办

### 5.1 前端 runId 与宿主 runId 未打通（2026-12-15 7.9 复核发现，7.10 已修复）

- 现状（修复前）：`Conversation.beginRun` 生成的 runId 只用于前端事件路由（`applyWireEvent` 的 runId 参数）；
  `chat.getRunDiff / rollbackRun / getRunTrace` 在宿主侧按 `Run.runId`（内核 `RunRecord.runId`）索引。
  终局 `ChatSendResult = SendResult & RunEvidence` 不含 runId，`Message.runId` 记的是前端 id，
  因此桌面端「查看变更 / 回滚 / 运行轨迹」会查到不存在的 Run（表现为空差异、回滚 skipped）。
- 为什么没被测试发现：mock 通道不校验 runId、L2 e2e 直接拿宿主 `Run.runId` 调用 RPC，
  两侧各自正确，缺一条「终局 → 前端 → 回读」的串联断言。
- 已修（7.10）：终局证据补 `runId`（契约 + `evidenceOf`），前端 `endRun` 记录宿主 runId 供抽屉使用；
  并补 web 侧断言与 L2 e2e（从终局帧取 runId 再读差异 / 轨迹）。

