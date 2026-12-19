# 变更记录：第八期（评测与 v1 收口）

- 日期 / 期次：2026-12-16 / 第八期（评测与 v1 收口）
- 触发类型：原计划（[v1-delivery-plan §2 第八期](../../../../../docs/planning/v1-delivery-plan.md)）
- 影响层：测试基建、性能记录、文档收口、Electron 窗口安全开关
- 原方案：[v1-delivery-plan 第八期](../../../../../docs/planning/v1-delivery-plan.md#第八期评测与-v1-收口)、
  [工程基线 §5.1 / §5.2 测试分层](../../../../../docs/engineering/engineering-baseline.md)、
  [工程基线 §9.1 性能指标](../../../../../docs/engineering/engineering-baseline.md)、
  [蓝图 §2 验收剧本 / §4.9 评测](../../../../../docs/blueprint/agent-v1-blueprint.md)

## 0. 记录载体说明

沿用 006–009 的单文件承载方式：范围、决策、任务与验收写在本文；实现完成后在 §4 补结果与偏差。
本期不引入新业务能力，只补齐「可执行证据」与收口文档，因此大部分交付物是测试、脚本与记录。

## 1. 范围

### 1.1 本期做

1. **L2.5 录制回放（VCR）**：版本化 cassette 格式、录制器（真实端点，显式运行）、回放器（离线，
   注入 `fetch` 接缝），样本覆盖文本流 / 工具调用流 / 429 / 畸形 data / 无 `[DONE]` 五类；
   断言只落在 `OpenAICompatibleProvider` 的事件序列与错误分类上。
2. **L3 golden tasks harness**：5 个来自本仓库的真实任务，固定 commit 与目标测试；判定脚本 =
   目标测试通过 + 全量测试不回归；记录解决率、步数、token、耗时；轨迹断言（读过相关文件、跑过验证）。
   harness 可重复执行，真实运行按需触发，不进入 `pnpm check`。
3. **验收剧本端到端**：按蓝图 §2 走完「读代码 → 改 3 个文件 → 跑验证 → 失败 → 自修 → 通过 →
   diff → 逐文件审阅 → 回滚」，用 L2 剧本驱动、真实工具与真实临时工作区，结果留档。
4. **性能基线三项**：冷启动、事件转发延迟、200 轮堆内存；脚本化测量 + 首次记录写入 `systems/`。
5. **`sandbox: true` 验证**：核对 preload 产物单文件且只依赖 Electron 内置模块，验证通过则开启；
   不通过则保留 `sandbox: false` 并写明原因。
6. **012 执行生命周期锚点评估**：只给结论，不默认补锚点。
7. **收口**：文档与实现对齐、缺口计划状态更新、测试基线数字更新。

### 1.2 本期不做

- 不新增业务功能，不改事件协议；除非证据显示现有事件无法还原验收剧本（见 D-8.10）。
- 不做公开 benchmark 对比（蓝图 §4.9：公开 benchmark 不作为日常迭代手段）。
- L3 不进入 CI / `pnpm check`：依赖真实模型与网络，抖动与成本不可控。
- 不做 web 端性能（渲染性能、包体积）基线，指标范围按基线 §9.1 只覆盖主进程三项。
- 不补权限持久化 / Plan 模式 / TodoWrite（第九期，条件期次）。

## 2. 设计决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-8.1 | VCR 的接入点是**全局 `fetch`**，不改 `OpenAICompatibleProvider` 生产代码 | `SSEClient` 已支持 `fetchImpl`，默认取全局 `fetch`；从 `fetch` 层注入即可让真实 SSE 解析、累积器、错误分类全部走原路径，测试与生产同构 |
| D-8.2 | cassette 为**版本化原始帧**：`{ cassetteVersion, recordedAt, request, exchanges[] }`，每帧是 SSE 原始文本 | 保留字节级真实（多行 `data:`、注释、畸形 JSON），解析逻辑不被回放层绕过；协议变化时版本号失配直接报错，不静默回退 |
| D-8.3 | 错误路径由**帧层面**表达（非 2xx 状态、畸形 data、无 `[DONE]`），回放层不伪造 `SSEClientError` | 否则测的是回放器而不是 provider 的错误翻译 |
| D-8.4 | 回放零延迟顺序推流；录制器只在显式脚本中使用，样本目录 `packages/agent-core/src/llm/vcr/__fixtures__/` | 回放要秒级稳定；录制需要真实 key 与网络，不能成为 check 的前置 |
| D-8.5 | L3 判定唯一标准 = **目标测试通过 + 全量测试不回归**；模型自述与人工观察不计分 | 蓝图 §4.9「判定必须客观可执行」 |
| D-8.6 | 验收剧本的自动化形态是 **L2 剧本 + 真实工具 + 真实临时工作区**；真实模型的同一剧本由 L3 承接 | 两者分工：L2 证明链路能走通且可重复，L3 证明模型能自己走通；混在一起会既不稳定又难定位 |
| D-8.7 | 性能测量口径：冷启动 = 主进程打点（进程启动 → 窗口 `did-finish-load`）；事件转发延迟 = RPC 帧从主进程发出到渲染端 Transport 收到（进程内，不含 IPC 与 React 渲染）的中位数 / p95；堆内存 = 200 轮假对话，比较前 50 轮与后 50 轮的 `heapUsed` 均值 | 与基线 §9.1 一一对应；只做量级判断，不设硬门槛 |
| D-8.8 | 性能脚本与 L3 脚本都不进 `pnpm check`；`check` 只保留可重复的轻量断言（如进程内事件转发延迟上限） | 噪声、耗时与外部依赖都不该阻塞日常提交 |
| D-8.9 | `sandbox: true` 先验证再开启：preload 必须单文件、只 import `electron` 内置模块；不满足则不开并记录 | 基线 §8.5：`sandbox: false` 是既成事实而非决定 |
| D-8.10 | 012 执行生命周期锚点**默认不补**：现有 `step` / `tool_start` / `tool_end` / `retry` / `compact` 事件与 7.8 轨迹已能还原剧本 | 蓝图 §4.8 要求克制；新增锚点会与轨迹形成第二套生命周期真相 |
| D-8.11 | 收口只改「状态与数字」，不改已定决策；缺口计划逐项写「已吸收 / 仍缺失 / 不做」 | 避免收口期顺手改范围，导致下一期前提漂移 |

## 3. 任务清单

- [x] 8.1 L2.5 VCR：cassette 格式 + 录制器 + 回放器 + 五类样本 + provider 事件/错误断言
- [x] 8.2 L3 golden tasks：任务集 + 判定脚本 + 指标与轨迹断言 + 可重复执行说明
- [x] 8.3 验收剧本端到端（L2 全链路）+ 运行记录留档
- [x] 8.4 性能基线三项：测量脚本 + 首次记录入 `systems/performance.md`
- [x] 8.5 `sandbox: true` 验证与开启（或写明不开启原因）
- [x] 8.6 012 执行生命周期锚点评估结论
- [x] 8.7 收口：文档对齐、缺口计划状态、测试基线数字
- [x] 8.8 第八期分层测试补齐与 `pnpm check` 全绿
- [x] 8.9 验收剧本补三场景：会话恢复 / 项目记忆 / 压缩（收口后按验收反馈追加）

## 4. 实现结果与偏差

### 8.1（2026-12-16）

- 新增 `packages/agent-core/src/llm/vcr/`：`types.ts`（cassette 格式 + 校验，版本失配即抛错）、
  `replay.ts`（`createReplayFetch`：按交换顺序零延迟推流，非 2xx 用文本响应表达，failure 用 fetch 拒绝表达，
  过滤 `content-encoding` / `content-length` / `transfer-encoding`）、`record.ts`（`createRecordingFetch`：
  响应体 tee 分流，边转发边落块；连接失败记 `failure`）。
- 样本目录 `src/llm/vcr/__fixtures__/`：`text-stream`（含 `: keep-alive` 注释行）、`tool-call-stream`
  （arguments 分三段拼接）、`rate-limit-429`、`malformed-data`、`broken-stream`（无 `[DONE]` 且无内容）。
- 录制器 `scripts/record-vcr.mjs`：需 `CODE_AGENT_API_KEY`，读 `agent-core/dist`，可选 `--tools`；
  只在显式运行时录制，不进入 `pnpm check`。
- 测试 9 例（`src/llm/vcr/__tests__/vcr.test.ts`）：文本流事件序列与拼接、工具调用增量与最终参数、
  429 → `rate_limit`、畸形 data → `invalid_output`、无 `[DONE]` → `stream_broken`、
  版本失配构造即抛错、交换耗尽 → `network`、录制→回放事件序列一致、连接失败录制与回放同构。
- 验证：`pnpm build:agent && pnpm build:contracts && pnpm check` 全绿（agent-core 357 / electron-main 238 /
  web 117 / rpc 93 / sse 110），依赖边界 6 条通过。
- 偏差：生产代码零改动——回放接在 `SSEClient` 默认使用的全局 `fetch` 上（D-8.1）；
  仓库内样本由协议样本按真实响应形态构造，**尚未用真实 key 录制**；
  录制器已就绪，拿到凭证后逐场景重录即可，格式与断言不用改。

### 8.2（2026-12-16）

- 纯逻辑（`packages/agent-core/src/evaluation/`，不进公共 API）：
  `types.ts`（任务 / 观测 / 判定数据结构）、`judge.ts`（目标测试 + 基线 + 轨迹断言 → 逐项证据）、
  `report.ts`（解决率 / 平均步数 / token / 耗时，token 无数据时为 null 并标注样本数）。
- 任务集 `scripts/l3/tasks/`：5 个 agent-core 小改动（`tool-manager-describe`、`context-clear-count`、
  `truncate-middle`、`path-guard-relative`、`classify-http-status`），每个含 `task.json`（提示词 /
  固定 commit `f3ace61` / 目标测试落点与命令 / 基线命令 / 轨迹断言）、`target.test.ts.txt`（隐藏测试）、
  `reference.patch`（仅用于自检）。
- 编排：`scripts/l3/prepare.mjs`（一次性 `git worktree` + 依赖 + `build:packages`）、
  `scripts/l3/run.mjs`（`--self-check` 用参考补丁验证判定链路；真实模式驱动 `Agent`、确认一律放行、
  跑目标测试与基线、还原工作区、输出 JSON 报告到 `scripts/l3/reports/`）。
- 判定口径：`agent-finished` / `target-test` / `no-regression` / `trace-read:*` / `trace-run:*`；
  基线命令为 `pnpm build:packages && pnpm check`（跨包 typecheck 与测试走 `dist`，不重建会看不到改动）。
- 测试 14 例（`src/evaluation/__tests__/evaluation.test.ts`）：判定各分支、轨迹提取、汇总口径（含空集与 null token）。
- 自检结果：5/5 PASS（目标测试与基线均通过），报告留档 `scripts/l3/reports/self-check-*.json`。
- 验证：`pnpm build:agent && pnpm build:contracts && pnpm check` 全绿（agent-core 371 / electron-main 238 /
  web 117 / rpc 93 / sse 110），依赖边界 6 条通过。
- 文档：新增 `packages/agent-core/openspec/systems/evaluation.md`（L2.5 / L3 两层的接入点、样本、
  判定、指标、隔离与限制）。
- 偏差：**真实模型基线尚未跑**（无可用 API key），`reference.patch` 与自检只能证明判定链路可用；
  token 指标暂记 null——provider 流未解析 usage，属数据源缺口（见 §5.1）；
  `pnpm-lock.yaml` 未入库，`prepare` 的离线安装在无 store 缓存时需联网重试。

### 8.3（2026-12-16）

- 新增 `packages/electron-main/src/rpc/e2e/__tests__/acceptanceScript.e2e.test.ts`：
  按蓝图 §2 走完整剧本——`read_file` → `edit_file` 改 3 个文件 → `run_command` 验证失败
  → 只修坏的那一个 → 再验证通过 → `finish` → 读差异 → 逐文件审阅 → 全部回滚。
- 剧本用 L2 MockProvider 驱动、真实工具与真实临时工作区；验证命令写入 `.agent/verification.json`，
  使 `Run.verification` 走真实识别路径（不是测试伪造字段）。
- 断言：两次 `run_command` 的退出码（1 → 0）、终局 `finished`、`changeSet.files` 三份、
  `verification = passed`、落盘 `RunRecord` 一致、`getRunDiff` 三份差异逐文件可见、
  轨迹两次 `tool_end` 且不含正文、全部回滚后文件回到初始内容且差异正文为空。
- 留档：`packages/agent-core/openspec/systems/evaluation.md` §3 记录剧本步骤、断言口径与运行方式。
- 验证：`pnpm check` 全绿（agent-core 371 / electron-main 239 / web 117 / rpc 93 / sse 110），边界 6 条通过。
- 偏差：验收剧本的自动化形态是 L2（可重复、零成本）；真实模型走同一条剧本仍待 L3 基线（§5.2）。

### 8.4（2026-12-16）

- 打点：`MainWindow` 新增可选 `onReady`（`did-finish-load` 一次）；`AppBootstrap` 在
  `CODE_AGENT_PERF=1` 时输出 `PERF_COLD_START_MS=<ms>` 并退出，生产不进入该分支。
- 脚本 `scripts/perf/`：`cold-start.mjs`（多次启动取中位数）、`event-latency.mjs`（500 帧中位 / p95 / 最大）、
  `heap.mjs`（200 轮、每 10 轮 GC 后采样，算前后 1/4 均值差与线性斜率）。
- 首次记录（`packages/electron-main/openspec/systems/performance.md`）：
  冷启动温热 5 次中位 **1358.7ms**（< 2s）、首次冷缓存 2268.3ms；
  事件转发 500 帧中位 0.000ms / p95 0.001ms（< 50ms）；200 轮堆内存 12.45→13.01MB、斜率 0.30MB/100 轮。
- 验证：`pnpm check` 全绿（agent-core 371 / electron-main 239 / web 117 / rpc 93 / sse 110），边界 6 条通过。
- 偏差：事件转发口径是进程内 loopback（不含 Electron IPC 与 React 渲染），不能当作用户可感知延迟；
  UI 侧真实时延仍以 Inspector 人工读数为准。冷缓存首次启动超线，见 §5.4。

### 8.5（2026-12-16）

- 前置验证发现真实缺口：preload 产物为 ESM（`index.mjs`）且把 `@code-agent/rpc/preload`
  留作外部依赖——沙箱化 preload 不能 require 外部包，也不支持 ESM。
- 修复：`electron.vite.config.ts` 的 preload 构建改为单文件 CJS（`format: 'cjs'`、`entryFileNames: 'index.js'`、
  `external: ['electron']`、`externalizeDeps.exclude: ['@code-agent/rpc']`）；产物 `dist/preload/index.js`
  12.26kB，全文只有一处 `require("electron")`。
- 开启：`MainWindow` 的 `sandbox: true`，preload 路径改为 `../preload/index.js`。
- 冒烟：应用启动后窗口加载完成，主进程执行 `typeof window.transport` 得到 `object`（桥已挂载）；
  冷启动温热复测 3 次中位 1341.7ms，无退化。
- 测试：`MainWindow.test.ts` 断言 `sandbox: true` 与新 preload 路径。
- 文档：`docs/engineering/engineering-baseline.md` §8.5 从「待验证改进项」改为「已开启 + 证据」。
- 偏差：冒烟只证明桥存在，未覆盖每个 RPC 方法的调用；功能回归由既有的全量测试与 e2e 承担。

### 8.6（2026-12-16）

评估 012 的三类锚点（`turn.start/end`、`llm.start/end`、`compact.start/end`），结论：**不补（暂缓）**。

| 012 锚点 | 现在能否还原 | 来源 |
| --- | --- | --- |
| turn 起止 / 总耗时 | 能 | 轨迹 `run_start` / `end{durationMs}`（7.8），会话状态机提供终局 |
| 压缩起止 | 能 | 轨迹 `compact{before, after}` + `context_compact` 事件 |
| 工具起止 / 耗时 | 能 | `tool_start` / `tool_end{durationMs}` + `tool_call_start/result` |
| 重试 | 能 | `llm_retry` 事件 + 轨迹 `retry` |
| 单次 LLM 请求耗时 | **不能** | 现有事件只有 `message_complete`（结束），无开始时刻 |
| 每轮 token | **不能** | provider 流未解析 `usage`（与 §5.1 同源） |

判定依据（012 自己的三条标准）：唯一缺口「单次 LLM 请求耗时 / token」无法由已有事件推导，
但它与 token 数据源同源，正确落点是 **provider 层解析 `usage` 后随一条事件带出**，
而不是新开生命周期通道——后者会与 7.8 轨迹形成第二套生命周期真相（D-8.10）。
触发重新评估：出现无法用现有事件定位的长任务卡顿，或需要按请求统计成本。

本轮无代码改动；012 文档已补该结论（`packages/agent-core/openspec/changes/012-execution-lifecycle/design.md`）。

### 8.7（2026-12-16）

- `docs/planning/v1-delivery-plan.md`：
  - §1.1 增加「第三～第八期已完成」与「第九期未启动」两行，测试基线更新为 **930 项**
    （agent-core 371 / electron-main 239 / web 117 / rpc 93 / sse 110）；
  - §1.2 增加收敛说明：除 D 权限引擎外，A/B/C 与四项缺口均已落地；
  - §1.3 五脏「现状」列改为实际状态（能控仍缺预算，明确未排期）；
  - §1.4 验收剧本各步骤「现状」由「无」改为「有」，并注明回滚不设「接受」；
  - §2 期次总览增加状态注（第三～第八期完成，第九期条件未启动）。
- `docs/planning/phase2-gap-plan.md` §5：`sandbox` / 变更审阅 / 验证路径 / 012 四项状态收敛，
  过期期次引用改为实际结论。
- 未改动代码；`pnpm check` 留到 8.8 作为最终门禁复核。

### 8.8（2026-12-16）

- 分层测试：本期新增 L1 14 例（evaluation 判定与汇总）、L2 1 例（验收剧本端到端）、
  L2.5 9 例（VCR）、窗口测试 1 处断言更新（sandbox / preload 路径）；
  其余行为由既有的包内 colocate 测试覆盖，未发现需要补测的缺口。
- 门禁复核：`pnpm build:agent && pnpm build:contracts && pnpm check` 全绿——
  **930 项测试**（agent-core 371 / electron-main 239 / web 117 / rpc 93 / sse 110），
  92 个测试文件，依赖边界 6 条规则通过；全仓无 `.skip` / `.only`。
- 与 §1.1 口径一致性：数字与 `docs/planning/v1-delivery-plan.md` §1.1 的收口数字一致；
  性能与 L3 脚本不在 `check` 内（D-8.8）。
- 结束判定逐条对照：L3 harness 可重复执行（自检 5/5，真实基线待 key，见 §5.2）；
  验收剧本端到端跑通并留档；三项性能有首次记录且无劣化项（冷缓存首次超线见 §5.4）；
  `sandbox: true` 已开启并有冒烟证据；`pnpm check` 全绿、无 `.skip` / `.only`。

### 8.9（2026-12-19）

验收反馈：三块功能「仅单测、无剧本」（会话恢复 / 项目记忆 / 压缩）。按 `dev/mock-script.json`
格式补三个场景，并在 `default` 话术菜单与根 `Agent.md` 中登记：

| 场景 | 触发 | 能证明什么 | 不能证明什么 |
| --- | --- | --- | --- |
| 会话恢复 | 「会话恢复」 | 在工作区根写入 `restore-demo.md` 后重启，历史列表 / 只读打开 / 变更 / 轨迹 | 恢复本身的正确性（由 L1 测试承担） |
| 项目记忆 | 「项目记忆」 | 宿主可读取 `AGENTS.md` | system prompt 注入（假模型看不到 prompt，需真实模型） |
| 压缩演示 | 「压缩演示」 | 20KB 长输出把上下文推过 `maxTokens × 0.8`，运行页签出现「压缩」 | `maxTokens` 被调大时不触发（降级为一句摘要收尾） |

- 轮次对应经 MockProvider 实跑校验：首轮 → 摘要请求（复用同一场景游标）→ 下一步，三段与剧本顺序一致；
  压缩场景依赖「压缩摘要请求的最后一条 user 消息是含触发话术的 transcript」这一事实，已在实测中确认。
- Web 开发态一键发送按钮（`ChatInput` 的 `DEV_SCENARIOS`）同步新增三条，与剧本 trigger 一一对应，可直接点击发送。
- 未改任何生产代码，仅剧本与文档；web 类型检查与 117 项测试通过，`pnpm check` 结果见本次提交说明。

## 5. 遗留待办

### 5.1 token 指标无数据源（2026-12-16，8.2）

- 现状：`OpenAICompatibleProvider` 只翻译 `content` / `tool_calls`，不解析流末的 `usage`；
  `RunUsage` 字段从第三期起已在落盘 schema 里预留，但没有任何写入方。
- 影响：L3 报告里 token 一律为 `null`，只能看解决率 / 步数 / 耗时。
- 接入点（未排期）：请求加 `stream_options: { include_usage: true }`，在 `message_complete`
  或单独事件里带出 usage，再由 `Session` 写入 `Run.usage`。属协议改动，需要单独立项。
- 同源缺口（8.6 评估）：单次 LLM 请求耗时也无来源（只有 `message_complete`，没有开始时刻）；
  与 token 一起在 provider 层补，不新开生命周期通道。

### 5.2 真实模型基线未跑（2026-12-16，8.2）

- 现状：harness 与判定链路已用参考补丁自检通过（5/5），但没有 API key，未产出真实模型基线。
- 下一步：拿到凭证后执行
  `node scripts/l3/prepare.mjs && CODE_AGENT_API_KEY=… node scripts/l3/run.mjs --workspace .l3/workspace`，
  把 `scripts/l3/reports/l3-*.json` 的结论回填 `openspec/systems/evaluation.md` 与 §4。

### 5.3 VCR 样本待真实录制（2026-12-16，8.1）

- 现状：样本按真实响应形态构造，协议字段与真实 provider 一致，但未用真实 key 录制。
- 下一步：`node scripts/record-vcr.mjs` 逐场景重录；格式与断言不变，版本号不升。

### 5.4 冷缓存首次启动 2.27s，超 2s 基线（2026-12-16，8.4）

- 现状：构建后首次启动（系统缓存未热）中位约 2.27s；温热后稳定在 1.35–1.54s。
- 候选原因：Electron 二进制加载、单包 2.9MB renderer 产物解析、macOS 首次签名校验。
- 下一步（未排期）：renderer 拆包 / 延迟加载；或明确把冷启动基线改为「温热条件」并在文档写死口径。
