# 二期缺口与期次排布

配套文档：[功能蓝图](../blueprint/agent-v1-blueprint.md)（做什么）、[工程基线](../engineering/engineering-baseline.md)（代码到什么程度算合格）。

## 0. 结论

- 二期可以启动，但**迭代 0 共 11 项**：3 项小时级、4 项机械迁移、3 项契约与闸门收口、1 项功能补齐。
- 真正**阻塞二期启动**的只有 3 类：构建/调试链路失效、会在 A 期落盘时返工的命名与目录、会让人拿错基线做决策的文档账目。
- **5 项决策已全部定案**（见第 4 节），无遗留待拍板项。
- 上一轮验收提到的"约 20 个游离改动"已核实为**已闭环**：当前工作区干净，web 领域重构与 rpc inspector 均已入库（最近为 `2c082fe`），无需排期。

## 1. 判定口径

| 判定 | 标准（满足任一） |
|------|------------------|
| **必须现在做** | ① 后续每一期都重复付利息；② 是另一项工作的硬前置；③ 成本随代码量线性增长 |
| **可以先记账** | 影响局部、可延后、延后不产生返工 |

---

## 2. 迭代 0：工程地基

### 2.1 立即（小时级）

| ID | 缺口 | 影响 | 动作 | 来源 | 阻塞启动 |
|----|------|------|------|------|----------|
| G01 | 根 `dev` 只构建一次库包，之后不再 watch | 改了 agent-core 源码却不生效，且无任何报错 | `dev` 先按序构建一次，再并行起四个 `tsc --watch` + electron-vite；必须显式 `--filter`，否则会带起独立 web vite 与 rpc example。构建顺序的切换跟随 G07，不提前改 | 基线 §7.3 §7.4 | **是** |
| G02 | 文档账目失真：`agent-core/001` 41 项、`fetch-sse-client/001` 25 项未勾选但有 check.md 验收；`web/001` 有完成未勾；`002/003` 仍引用已废弃的 `packages/shared`；二期大纲基线数字 226/11/22/90 已过时（实测 615） | 用错的账做优先级判断 | 逐包补勾；改路径引用；基线更新为 agent-core 270 / electron-main 72 / rpc 93 / sse 110 / web 70 | 验收输入 3、8 | **是** |
| G03 | 项目记忆仍写"abort 只置标志不打断网络" | 后续会基于错误前提做决策 | 更正记忆：010-abortable-gates 已打通全链路 | 验收输入 7 | 否 |

### 2.2 机械迁移（半天级）

| ID | 缺口 | 影响 | 动作 | 来源 | 阻塞启动 |
|----|------|------|------|------|----------|
| G04 ✅ | `libs/rpc` 曾用 `tsx --test`，不在统一测试覆盖内（12 个文件） | 违反"统一 Vitest"硬约束；检查闸门不完整 | 已完成：12 个文件改用 `vitest`，新增 `vitest.config.ts`，删除 `tsx` 依赖，`test` 改为 `vitest run` | 基线 §5.8 | 否 |
| G05 ✅ | 测试目录不一致：agent-core 用独立 `test/`，web/electron-main colocate | 搬迁成本随文件增长 | 已完成：56 个测试文件迁入 `src/`，五个包统一 colocate；`tsc` 包补 `exclude` 与 `tsconfig.test.json` | 基线 §3.2 | 否 |
| G06 ✅ | 代码仍是 `Turn`（`TurnId` / `turns/` / `startTurn`），蓝图已定名 `Run` | A 期若按 `turns/` 落盘，之后改名要做 migration | 已完成：`Turn*` → `Run*`，含 `RunId` / `startRun` / `nextRunId` / `toRunOutcome` | 蓝图 §8、基线 §3.2 | **是** |
| G07 ✅ | `agent-core` 曾依赖 `@code-agent/contracts`（25 个文件，全是 `import type`） | 违反 §1.7；阻塞 contracts schema-first | 已完成：内核自持全部词汇（capabilities / tools / agent-events / AgentConfig / session），contracts 改为类型 re-export，依赖与构建顺序反转 | 基线 §1.7 §2.7 | 否 |

> G04 / G05 / G06 / G07 / G08 / G09 / G11 已完成并验证：全量 639 测试通过（agent-core 272 / electron-main 82 / rpc 93 / sse 110 / web 82），
> 五个包 typecheck 通过，`build:packages` 与新构建顺序（rpc → sse → agent-core → contracts）通过；
> contracts 产物无 agent-core 运行时导入（仅注释提及）。

### 2.3 收口（依赖 2.1–2.2 完成）

| ID | 缺口 | 影响 | 动作 | 来源 | 阻塞启动 |
|----|------|------|------|------|----------|
| G08 ✅ | `PathGuard` 曾直接 import `node:fs` 做 `realpath` | 违反"零宿主依赖"，是边界脚本第一个报错点 | 已完成：`RealPathPort` 注入，PathGuard 不碰 fs，Node 适配器隔离在 `support/realPathPort.ts` | 基线 §8.2 | 否 |
| G09 ✅ | 错误类只有 `name`，无稳定 `code`；`WireError` 不存在 | 契约缺口，RPC 错误分支会越铺越散 | 已完成：内核码 `src/errors/codes.ts`，contracts 汇总 `ErrorCode` 并定义 `WireError`；现有会话/路径错误类带稳定 `code`，已用码未改 | 基线 §4.2–4.4 | 否 |
| G10 ✅ | 无统一检查入口、无依赖边界检查 | 第 1 章约束全靠自觉 | 已完成：`pnpm check`（typecheck + 全仓 test + `scripts/check-boundaries.mjs` 六条规则），并做负向验证确认能拦截违规 | 基线 §6.2 §6.3 | 否 |

G10 必须排在 G04 / G07 / G08 之后，否则闸门一上线就是红的。

### 2.4 `ask_user` 补齐（G11，已完成）

引擎侧已完成，宿主侧缺失，属"说了没做"，会让后续设计继续错误地依赖它。

| 子项 | 内容 |
|------|------|
| 注入方式 | `ChatServiceImpl` 以 **options 形式**注入 `onAskUser`，不使用第三位置参数 |
| 通道 | 新增一条问答 RPC 往返（独立请求，不带事件流） |
| 契约 | 回答二选一：`selected`（选项 id）或 `text`（自由输入）；回填为人类可读文本，**不新增 `AgentEvent` 类型** |
| UI | renderer 选择 / 自由输入弹层，与确认卡片同层级 |
| 测试 | 注入侧单测 + 弹层交互测试 + RPC 往返用例 |

已完成（2026-11-08）：采用方案 2——问题随既有 `tool_call_start.arguments` 送达，新增 `chat.answerUserInput(toolCallId, response)` 一条 RPC；`ChatServiceImpl` 以 `ChatServiceOptions.onAskUser` 注入并维护待答表（首答生效、未知/重复忽略、流中止与 5 分钟超时按未作答收口）；renderer 在工具卡片内按 `ask_user` 判别弹层，支持单选 / 多选 / 自由输入，回答成功后回到 running，轮次结束面板随 `pendingAskId` 归零关闭。未新增 `AgentEvent`。

---

## 3. 二期迭代归属

| 期次 | 缺口 | 动作 | 来源 |
|------|------|------|------|
| **A 持久化** | `apiKey` 明文存 `userData/config.json` | 用 `safeStorage` 加密，`isEncryptionAvailable()` 不可用时退回明文并提示 | 基线 §8.4 |
| | 会话落盘 | 结构按 G06 改名后的 `runs/` 定稿，避免二次 migration | 大纲 A |
| **B 引擎健壮性** | 错误分类与重试只做了分类，未接重试 | 429/5xx/网络指数退避；`retryable` 由内核给出 | 蓝图 4.6 |
| | 中断语义三分类 | 流式残文固化 + 标记 `interrupted`；未执行/执行中工具分别回填 | 蓝图 4.10 |
| | `Agent.ts` 589 行四职责 | 拆为 ReAct 循环 / 工具编排 / 事件发射 / 压缩触发 | 基线 §3.3 |
| | 工具结果截断策略分散 | 按 D1 落两层阈值：1MB 读取前 `stat` 判定、100KB 工具出口统一截断（`run_command` 保留尾部）；移除 `ContextManager` 的二次字节截断 | 基线 §9.3 |
| **C 工具元数据与安全** | `run_command` 缺危险命令黑名单 | 黑名单 + 其余逐次确认 | 蓝图 4.11 |
| | 子进程继承完整 `process.env` | 按白名单最小化 | 基线 §8.3 |
| | 只杀 shell，孙进程残留 | `detached: true` + `process.kill(-pid)` | 基线 §8.3 |
| | `.agent/` 未受 PathGuard 保护 | 扩展为受保护目录清单（与 `.git` 同级） | 基线 §8.2 |
| | 工具元数据模型缺失 | `readOnly / destructive / network / requiresConfirmation / paramPatterns` | 大纲 C |
| **D 权限引擎** | 仅逐次确认，无规则 | 规则 DSL + `deny > ask > allow` 匹配 + `permissions.json` | 大纲 D |

---

## 4. 决策记录（已定）

| # | 决策 | 落点 |
|---|------|------|
| D1 | 大文件阈值采用**分层方案** | 单文件 1MB：读取前 `stat` 判定，超限不读，提示改用行范围读取或搜索；单次回传 100KB：在**工具出口**统一截断，`run_command` 保留尾部、其余保留头部，标记格式 `[输出已截断：原始 N 字节，已保留 M 字节]`。已同步工程基线 §9.3、一期 PRD |
| D2 | 文件变更监听**不补** | 一期 PRD 已标注降级并移除验收项；该能力移至后续评估 |
| D3 | 边界脚本**六条规则全部修完再上线** | 不采用逐条启用 |
| D4 | `Run` 重命名排在 **A 期之前** | 与 G05 合并为一次搬迁，避免二次 migration |
| D5 | `ask_user` **补齐**，归入迭代 0 | 任务拆分见 §2.4（G11） |

## 5. 更后

| 缺口 | 现状 | 处理 |
|------|------|------|
| `sandbox: false` | 第八期已开启 `sandbox: true`：preload 改单文件 CJS（仅 require electron）后验证桥可用 | 已完成（2026-12-16） |
| 变更审阅（快照 / 回滚） | 第七期已完成：快照、diff、回滚、冲突检测 | 已完成 |
| 验证路径探测（蓝图 4.5） | 第六期已完成：探测优先级、`.agent/` 确认、`Run.verification` | 已完成 |
| 012 执行生命周期 | 第八期评估：turn / compact / 工具 / 重试均可由轨迹还原；单次 LLM 耗时与 token 同源于 usage 缺口 | 暂缓，不补锚点 |
| 文件变更监听 | 已降级（D2） | 后续评估，不进二期 |

---

## 6. 依赖顺序

```text
G01 构建顺序 ──┐
G02 文档账目   ├─→ 其余一切改动可被验证
G03 记忆更正 ──┘

G05 colocate ─┬─→ G06 Run 重命名 ──→ A 期落盘 schema（runs/）
              └─→ 后续所有文件搬迁只做一次

G04 rpc→Vitest ──┐
G07 脱 contracts ─┼─→ G10 pnpm check + 边界脚本
G08 PathGuard 端口化 ─┘

G07 脱 contracts ──→ contracts schema-first（基线 §2.7 第 0 步）
G09 错误契约 ──→ A 期新增 RPC 方法的错误分支（否则会铺散）
G09 错误契约 ──→ G11 问答 RPC（错误分支统一后再加新通道更省事）
A 的 JsonFileStore ──→ apiKey safeStorage（先有存储抽象，才有加密落点）
```

两条不可颠倒的：

- **G06 必须早于 A**。先落盘 `turns/` 再改名，等于自己制造一次 migration。
- **G10 必须晚于 G04 / G07 / G08**。否则闸门上线即红，会被当成噪音关掉。

所有待拍板项均已定案（见第 4 节），无遗留决策。
