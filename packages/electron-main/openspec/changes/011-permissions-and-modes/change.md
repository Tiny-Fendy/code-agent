# 变更记录：第九期（权限持久化与简单清单，范围 A）

- 日期 / 期次：2026-12-19 / 第九期（条件期次，按方案 A 执行）
- 触发类型：原计划（[v1-delivery-plan §2 第九期](../../../../../docs/planning/v1-delivery-plan.md)），用户确认只做「权限」部分
- 影响层：代码（contracts / agent-core / electron-main / web）、`systems/`、mock 剧本
- 原方案：[v1-delivery-plan §3 第九期](../../../../../docs/planning/v1-delivery-plan.md)（Q1 缩减后的 D 任务）

## 0. 记录载体说明

沿用 006–010 的单文件承载方式：范围、决策、任务与验收写在本文；实现完成后在 §4 补结果与偏差。

## 1. 范围

### 1.1 本期做（方案 A）

1. **权限持久化**：`permissions.json`（第三期已建分区）定 schema `version: 1`，写入走 `JsonFileStore`（原子写 + `.bak`）。
2. **简单允许/拒绝清单**：按**工具名**匹配；`deny > allow > ask`；不做规则 DSL、不做 `paramPatterns` 匹配。
3. **`ToolPolicy` 端口**：内核声明 `decide(tool, call) => 'allow' | 'ask' | 'deny'`；构造工具列表时过滤 `deny`，执行前再判一次，异常 fail-closed。
4. **接入确认路径**：`allow` 跳过确认、`deny` 直接返回拒绝结果，其余仍走既有确认卡片。
5. **设置页简单列表**：工具名 allow / deny 勾选，保存后重启仍生效；不做规则管理页。
6. **测试与文档**：L1 覆盖匹配与持久化，L2 e2e 覆盖 deny 不弹确认、allow 跳过确认；`systems/permissions.md` 新建。

### 1.2 本期不做（顺延）

- **Plan / Build 双模式**：留作后续批次（需要模式开关 + 提示词 + 白名单联动，与权限清单无硬依赖）。
- **TodoWrite**：留作后续批次（工具 + 清单 UI + 落盘）。
- 完整规则引擎 / 规则 DSL / `paramPatterns` 匹配（Q1 已定，v1 不做）。
- 跨工作区权限、按会话覆盖、权限变更审计日志。

## 2. 设计决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-11.1 | 清单按工具名精确匹配，优先级 `deny > allow > ask` | Q1 缩减后的最小可用集；表达式规则留到 DSL 期 |
| D-11.2 | 文件形状 `{ version: 1, allow: string[], deny: string[] }`；写入前规范化（去空白、去重、排序、从 allow 剔除 deny） | 落盘无歧义，避免「同一工具同时在两张表」的判定分歧 |
| D-11.3 | 读取失败 / 迁移失败回落空规则并告警，不阻断启动 | 空规则等于「全部走确认」，是安全默认；权限故障不应让应用起不来 |
| D-11.4 | `ToolPolicy` 放内核端口，宿主只提供规则 | 与 `confirm` / `snapshot` 同构；内核零 IO，且避免宿主在工具可见性上另开一套 |
| D-11.5 | 判定在 `ToolOrchestrator` 发 `tool_call_confirm` 事件之前完成 | `allow` 不该闪一张确认卡片；`deny` 不该让用户点「允许」再失败 |
| D-11.6 | `deny` 直接回填工具错误结果（文案固定说明被策略拒绝），会话不进入 `awaiting_confirm` | 语义是「这个工具不可用」，不是「你拒绝了」 |
| D-11.7 | `finish` / `ask_user` 不可被 `deny`（写入时过滤并告警） | deny 掉收口工具会让 Run 无法结束，属于自伤配置 |
| D-11.8 | 策略端口抛异常按 `deny` 处理 | 与确认端口 fail-closed 一致 |
| D-11.9 | 设置页只做工具名勾选列表，保存即写盘；不做「常用组合」「导入导出」 | 本期目标是可维护，不是规则管理 |
| D-11.10 | Plan/Build 与 TodoWrite 不在本期 | 用户明确选择方案 A；两者各自有独立 UI 与落盘，混做会让验收边界模糊 |

## 3. 任务清单

- [x] 9.1 契约与存储：`PermissionRules` 类型、`PermissionsService` RPC、`permissions.json` schema 与实现、启动加载、单测
- [x] 9.2 内核 `ToolPolicy` 端口：工具列表过滤 / 执行前判定 / fail-closed + 单测
- [x] 9.3 宿主接线：策略适配器、`SessionPorts` 透传、组合根装配、RPC 注册
- [x] 9.4 Web 设置页简单列表：工具勾选、保存、生效说明
- [x] 9.5 分层测试：L1 策略与存储、L2 e2e（deny 不弹确认 / allow 跳过确认）
- [x] 9.6 文档与 mock：`systems/permissions.md`、`storage.md` 分区状态、`Agent.md`、计划状态、mock 剧本
- [x] 9.7 收口：`pnpm check` 全绿、测试基线数字、偏差记录

## 4. 实现结果与偏差

### 9.1（2026-12-19）

- 契约：新增 `packages/contracts/src/permissions/index.ts`（`PermissionRules { allow, deny }`），
  `PermissionsService`（`get` / `set`）加入 `MainServices`，编译期服务名断言通过。
- 存储：新增 `store/permissionsSchema.ts`——文件形状 `{ version: 1, allow, deny }`；
  `normalizeRules` 统一做去空白 / 去重 / 排序 / deny 优先 / 控制流工具保护（`finish`、`ask_user` 不入 deny）；
  `permissionsMigration0to1` 兜底无版本文件。
- 服务：新增 `rpc/services/PermissionsServiceImpl`——`load()` 预载缓存（读取或迁移失败回落空规则并告警），
  `set()` 规范化后原子写（`.bak` 同步写入），`getCached()` 供同步判定使用。
- 装配：`registerServices` 在配置之后加载权限并注册为第四个服务；`storage.md` 分区状态由「无写入方」改为实际写入方。
- 测试：schema 7 例（规范化 / deny 优先 / 控制流保护 / 非法输入 / 迁移）；服务 6 例
  （缺省空规则 / 损坏回落并告警 / 读取规范化 / 写入带版本 / 重启可读 / 缓存副本隔离）；
  `registerServices` 断言更新为四个服务。electron-main 252 项通过。
- 偏差：无。

### 9.2（2026-12-19）

- 新增 `agent-core/src/tools/policy.ts`：`ToolPolicyDecision`、`ToolPolicyInput`、`ToolPolicy` 端口；
  `decideToolPolicy` 统一兜底——端口缺失→`ask`，异常或非法返回→`deny`；`toPolicyInput` 投影元数据。
- `AgentOptions.toolPolicy`；`Agent` 构造时按 `deny` 过滤 `ToolManager` 白名单（模型不可见），
  并把策略传给 `ToolOrchestrator`。
- `ToolOrchestrator` 在**发确认事件之前**判定：`deny` 直接回填「已被权限策略禁用」结果（不发 confirm / start），
  `allow` 跳过确认，`ask` 才按 `requiresConfirmation` 走原确认流程；执行前判定带 `call`，可收紧仅按参数拒绝的策略。
- 契约注释同步生效范围：确认/拒绝实时生效；可见性是 Agent 构造时快照，新会话或恢复后才变化。
- 测试 8 例：编排器 5（allow 无确认事件 / ask 走确认 / deny 短路 / 异常 fail-closed / 执行前二次判定），
  Agent 3（deny 不可见 / allow 仅跳确认 / 异常按 deny 隐藏）。agent-core 379 项通过。
- 偏差：无。

### 9.3（2026-12-19）

- 内核透传：`SessionPorts.toolPolicy?` 声明；`Session` 构造 `Agent` 时注入，恢复会话同样生效。
- 宿主适配器：新增 `PermissionsToolPolicy`，把 `permissions.json` 的 allow/deny 翻译成三态判定；
  每次判定都读 `PermissionsServiceImpl.getCached()`，因此设置保存后确认/拒绝**立即**变化。
- 装配：`SessionHostDeps.toolPolicy` 可选注入（缺省不启用，行为与第九期之前一致）；
  组合根创建策略并同时传给 `SessionHost` 与服务注册表。
- 生效边界（写入契约注释与本文件）：可见性是 Agent 构造时快照，当前会话中途保存的新规则
  只影响确认/拒绝判定；要让被 deny 的工具立刻从模型工具清单消失，需要新建会话或恢复后的 Agent 重建。
- 测试 4 例：适配器 3（deny 优先 / allow 与 ask / 每次读当前规则）；SessionHost 1（策略注入 ports，缺省不注入）。
  electron-main 256 项通过。
- 偏差：无。

### 9.4（2026-12-20）

- 契约：`PermissionToolInfo`（名称 / 描述 / 只读 / 高危 / 需确认 / 控制流）与 `permissions.getTools()`。
- 宿主：`PermissionsServiceImpl` 新增 `toolCatalog` 依赖；组合根惰性建一个 `ToolManager` 读取内置工具元数据
  （只读元数据、不参与执行，工作区切换无需重建），并把 `PROTECTED_TOOLS` 标为 `protectedTool`。
- Web：新增 `permissionsStore`（规则 + 工具清单 + 保存）与 `PermissionsModal`——每个工具一行，
  三态下拉「默认（每次确认）/ 允许（跳过确认）/ 禁用（模型不可见）」，控制流工具下拉置灰；
  设置弹窗底部加入口按钮。草稿态与已保存规则分离，取消不写盘。
- 文案明确两件事：按工具名生效、不区分参数；危险命令黑名单独立生效（允许 `run_command` 不等于放行 `rm -rf`）。
- mock：`permissions.get / getTools / set` 内存态实现，六个演示工具覆盖只读 / 需确认 / 高危 / 控制流四类标签。
- 验证：`pnpm check` 全绿，955 项；边界 6 条通过。
- 偏差：设置页入口是「设置弹窗 → 按钮 → 独立工具权限弹窗」，而非把长列表塞进配置表单；
  mock 工具清单是固定演示数据，不含 search_regex 等其余内置工具。

### 9.5（2026-12-20）

- L2 全链路（新增 `permissionsPipeline.e2e.test.ts`）：真实装配 `PermissionsServiceImpl` +
  `PermissionsToolPolicy` + `SessionHost`，规则经 RPC 写入 `permissions.json` 后生效。
  覆盖四例：`allow` 命中不弹确认且文件落盘；`deny` 命中无确认、无 `tool_call_start`、结果含「权限策略」；
  未命中规则仍弹确认（回归默认路径）；`permissions.get` 返回规范化结果（deny 优先、`finish` 不入 deny）。
- L1 补齐：`permissionsStore` 4 例（并行加载 / 失败保留旧状态 / 保存更新 / 保存失败保留旧规则）；
  `PermissionsServiceImpl.getTools` 1 例（透传 catalog、未装配为空）。
- 验证：`pnpm check` 全绿，964 项（electron-main 261 / web 121）；边界 6 条通过。
- 偏差：e2e 未断言「模型可见工具清单」——MockProvider 忽略 tools 参数；可见性由 9.2 的 Agent 单测覆盖。

### 9.6（2026-12-20）

- 新建 `systems/permissions.md`：定位、规则模型与规范化口径、持久化形状、`ToolPolicy` 判定链路、
  生效时机表（可见性快照 vs 确认/拒绝实时）、设置页交互、已知限制。
- 索引同步：`systems/README.md` 收录权限子系统；`systems/storage.md` 的 `permissions.json`
  分区状态改为「第九期起由 `PermissionsServiceImpl` 写入」，并交叉引用方案文档。
- 根 `Agent.md` 快速开始的演示清单补「工具权限」一步（设置 → 管理工具权限 → 允许/禁用 `write_file`，
  规则落在 `<userData>/permissions.json`）；`packages/electron-main/Agent.md` 补两个服务文件的目录说明、
  `PermissionsServiceImpl` / `PermissionsToolPolicy` 小节与 systems 索引。
- 计划状态：[v1-delivery-plan](../../../../../docs/planning/v1-delivery-plan.md) 的 §1.1、§1.2、§1.3、§1.5 状态行与
  §2 状态注更新；§3 第九期补「执行状态（2026-12-20）」，写明判定放在内核 `ToolOrchestrator` 的偏差。
- mock 剧本：**不改** `dev/mock-script.json`——剧本按固定话术切换对话分支，权限判定发生在工具调用之前，
  与话术无关；演示路径改为「任意写文件话术 + 设置页切换允许/禁用」，已写入根 `Agent.md`。
- 验证：纯文档改动，复跑 `pnpm check` 仍 964 项全绿。
- 偏差：无。

### 9.7 收口（2026-12-20）

- `pnpm check` 全绿（typecheck + 全仓 test + 依赖边界 6 条）；无 `.skip` / `.only`（全仓测试文件检索 0 命中）。
- 测试基线：**964 项**——agent-core 379 / electron-main 261 / web 121 / rpc 93 / sse 110；
  相对第九期开工前（930 项）净增 34 项，全部落在权限链路（schema 7 / 服务 7 / 策略适配 3 /
  编排器 5 / Agent 3 / SessionHost 1 / e2e 4 / web store 4）。
- 偏差汇总（详见各任务小节）：判定位置在内核 `ToolOrchestrator` 而非 `SessionHost` confirm 路由（D-11.5）；
  设置页入口为「设置弹窗 → 独立工具权限弹窗」；mock 工具清单是六个演示工具的子集；
  e2e 不断言模型可见工具清单（由 Agent 单测覆盖）；`dev/mock-script.json` 未改（权限与话术无关）。
- 变更复审：本期偏离均已记入本文件且无 `open` 项；后续期次无硬依赖（Plan/Build 与 TodoWrite 可独立开工），
  决策已双同步到 `systems/permissions.md`、`systems/storage.md` 与 `docs/planning/v1-delivery-plan.md`。
- §5 遗留待办确认保留，均为「能力边界」而非「本期未完成」。

## 5. 遗留待办

- 清单粒度是「整个工具」：允许 `run_command` 等于允许它的一切用法，只有危险命令黑名单兜底；设置页文案必须写清。
- 清单升级为规则 DSL 时需要一次 migration；`version` 字段已预留。
- Plan/Build 与 TodoWrite 未做，见 §1.2。
