# 变更记录：第三期（持久化与会话恢复）收尾复审

- 日期 / 期次：2026-11-08 / 第三期（A）
- 触发类型：T3 更优方案（历史流水裁剪）；T6 实现缺陷（稳定 id、前置位置）
- 影响层：`systems/`、代码
- 原方案：[v1-delivery-plan §3 第三期](../../../../../docs/planning/v1-delivery-plan.md)、
  [change-management §5.3 前提清单](../../../../../docs/planning/change-management.md)

## 0. 记录载体说明

`packages/electron-main/openspec/changes/` 到 `004-session-host`，第三期未建主 change 包。
按 change-management §5.4，本目录只含 `change.md`，承载本期复审结论与偏差清单；
后续期次必须在开工前建立对应的主 change 包（第四期从 `006` 起）。

## 1. 本期完成度

### 1.1 交付物

| 交付物 | 状态 | 代码 / 测试证据 |
| --- | --- | --- |
| `JsonFileStore`：读 / 写 / 原子写 / `.bak` 回滚 / 故障注入 | 完成 | [JsonFileStore.ts](../../../src/store/JsonFileStore.ts)；[JsonFileStore.test.ts](../../../src/store/JsonFileStore.test.ts) 覆盖截断恢复、`.bak` 缺失/损坏、rename 失败、tmp 残留、并发写 |
| Schema 版本 + 顺序 migration + 旧 config 迁移 | 完成 | [schema.ts](../../../src/store/schema.ts)、[configSchema.ts](../../../src/store/configSchema.ts)、[migrations.ts](../../../src/store/migrations.ts)；[migrations.test.ts](../../../src/store/migrations.test.ts) 14 项；[ConfigServiceImpl.test.ts](../../../src/rpc/services/ConfigServiceImpl.test.ts)「接管旧明文配置」 |
| 数据分区 | 完成 | [StoragePaths.ts](../../../src/store/StoragePaths.ts)；[JsonSessionStore.test.ts](../../../src/store/JsonSessionStore.test.ts)「create 建立 meta 与 runs/summaries/snapshots 分区」；`permissions.json` 仅建路径 |
| `JsonSessionStore` 实现 `SessionStore` 全部方法 | 完成 | [JsonSessionStore.ts](../../../src/store/JsonSessionStore.ts)；`sessionStoreContract.testkit.ts` 对内存/JSON 两套实现各跑一遍；另有 8 项 JSON 特有测试 |
| `ConfigServiceImpl` 迁移 + safeStorage 加密/回退/状态 | 完成 | [ConfigServiceImpl.ts](../../../src/rpc/services/ConfigServiceImpl.ts)、[ElectronSecretCodec.ts](../../../src/store/ElectronSecretCodec.ts)；15 项测试覆盖旧明文接管、加密不可用回退、密文损坏、加密失败不回退明文 |
| `SessionHost` 切换 JSON store + 启动恢复 + 新建入口 + 关闭只读 | 完成 | [SessionHost.ts](../../../src/rpc/services/SessionHost.ts)；[SessionHost.test.ts](../../../src/rpc/services/SessionHost.test.ts)「恢复最近一个未关闭会话」「全部会话已关闭：直接新建」「newSession...」 |
| Web 历史列表、只读流水、新建会话、恢复失败提示 | 完成 | [SessionHistoryDrawer.tsx](../../../../web/src/presentation/components/History/SessionHistoryDrawer.tsx)、[sessionHistoryStore.ts](../../../../web/src/presentation/store/sessionHistoryStore.ts)、[TopBar](../../../../web/src/presentation/components/TopBar/index.tsx)；浏览器 4 项实测 + [sessionHistoryStore.test.ts](../../../../web/src/presentation/store/sessionHistoryStore.test.ts) 8 项；[ChatSessionService.test.ts](../../../../web/src/application/ChatSessionService.test.ts)「newSession...」 |
| Schema 一次定全（Run 字段 / 稳定 id / 九类 outcome 字段） | 完成 | [schema.ts](../../../src/store/schema.ts) 字段齐全；`finalizeRun` / `toRunRecord` / `toRunOutcome` 已完整往返；`JsonSessionStore.test.ts`「finalizeRun→load 完整带回扩展字段与九类错误字段」逐字段断言 |
| 存储设计文档 | 完成 | [storage.md](../../systems/storage.md) §1–§9，含 §6 中断取舍、§8.4 明文残留核查；本次补 §10 变更记录 |

### 1.2 结束判定

| 结束判定 | 状态 | 证据 |
| --- | --- | --- |
| 写入中途崩溃不丢已确认数据、不产生半截文件；损坏时从 `.bak` 恢复 | 完成 | `JsonFileStore.test.ts` 的 rename 失败 / 截断恢复 / 并发写；`JsonSessionStore.test.ts` 的 header 已写、meta 写失败 / finalize 写失败 |
| 中断轮次只保留元信息，恢复后为 `interrupted` | 完成 | `sessionStoreContract.testkit.ts`「只有 header 的会话：加载后标记为 interrupted」；[storage.md](../../systems/storage.md) §6 |
| 重启恢复最后会话，`Context = 最后摘要 + 其后 Run 重放`，回到 `idle` | 完成 | `SessionHost.test.ts`「恢复最近一个未关闭会话」；`session.recovery.test.ts`「存在摘要时：system → 最后摘要 → 覆盖边界之后的 Run」 |
| 历史列表列出关闭会话，打开只读；新建会话可用 | 完成 | `SessionHost.test.ts` 的 `listSessions` / `getTranscript` / `newSession`；浏览器实测历史抽屉 4 项 PASS |
| 恢复失败随历史列表返回并在渲染侧显式提示 | 完成 | `SessionHost.test.ts`「listSessions 按 updatedAt 倒序返回摘要，并带出恢复失败信息」「恢复失败：回退新建，记录失败信息并输出 warn，不阻断 init」；TopBar 红点 + 抽屉 Alert |
| 磁盘 apiKey 为密文；加密不可用回退明文且设置页提示 | 完成 | `ConfigServiceImpl.test.ts` 三种场景；设置页 `ConfigStorageAlert`；[storage.md](../../systems/storage.md) §8.2 |
| migration 有单测；`pnpm check` 全绿 | 完成 | `migrations.test.ts` 14 项；本次复审后重跑 `pnpm check` 通过 |

## 2. 后续前提一致性

| 后续期次 | 前提核对 | 结论 |
| --- | --- | --- |
| 第四期 B | `Run.outcome` 九类字段已预留（`schema.ts`）；`messages` 稳定 id 为 `<runId>:m<序号>`；中断收口只返回 `interrupted`，不改 schema；error 翻译仍在 provider 层，本期未改变分类位置；`toRunOutcome` 已保留 `kind/retryable/attempts/hint` | 成立；第四期只需写入分类值，不需要再补透传 |
| 第五期 C | `Tool` 接口与 `ToolManager.register/getDefinitions` 可继续扩展元数据；`PathGuard` 仍是文件工具的唯一入口；代码中无 `.agent/` 特殊放行 | 无偏差；`.agent/` 保护本身是第五期交付物 |
| 第六期 验证 | `Run.verification` 已在 schema 并具备完整往返；`SessionScope` 当前只有 `workspace/configSnapshot`，尚无 `projectMemory`；`.agent/` 尚未由宿主写入 | 偏差 D4：`projectMemory` 未预留，但为可选字段加法，不触发 migration；`.agent/` 属第五/六期交付 |
| 第七期 审阅 | `sessions/<id>/snapshots/` 目录已创建；`Run.changeSet` 已在 schema 并具备完整往返；写工具尚无 `SnapshotPort` 注入缝；保留策略尚未写入文档 | 偏差 D2/D6：端口与保留策略需在第七期首任务补；目录与字段已就绪 |
| 第八期 评测 | 错误分类依赖第四期完成；验证命令依赖第六期；快照/diff 依赖第七期；性能指标口径本期未改动 | 无第三期偏差；第四期完成后复审错误分类稳定性，第八期前确认三项指标口径 |
| 第九期（条件） | `permissions.json` 分区已建，当前无写入方；`version` 尚未定义；confirm 端口是可替换函数；`ToolConfirmRequest` 携带工具名 | 偏差 D5：`version` 随第九期首次写入定义；confirm 端口与工具名匹配可行 |

## 3. 偏差清单

| 编号 | 偏差内容 | 影响后续期次 | 建议处置 | 落点 |
| --- | --- | --- | --- | --- |
| D1 | 本期未建主 change 包 | 复审 / 流程 | 本记录承载复审结论；后续期开工前建包 | 已完成（本文件） |
| D2 | 写工具尚无 `SnapshotPort` 注入缝 | 第七期 | 第七期首任务增加端口与 `ToolContext` 注入；不改落盘 schema | 第七期 T1 |
| D3 | `RunRecord` 曾未携带 `model/usage/steps/verification/changeSet`，`toRunOutcome` 曾丢弃 `kind/retryable/attempts/hint` | 无（已关闭） | 已补齐 `finalizeRun` 写入、`toRunRecord` 加载与 `toRunOutcome` 分类字段往返；`JsonSessionStore.test.ts` 覆盖九类 kind | 已完成 |
| D4 | `SessionScope.projectMemory` 未预留 | 第六期 | 第六期加可选字段，由宿主读取 `AGENTS.md` 注入；无 migration | 第六期 T1 |
| D5 | `permissions.json` 尚无 `version` | 第九期（条件） | 第九期首次写入时定义文件 schema 与版本；分区已存在 | 第九期 T1 |
| D6 | 快照保留策略未写入文档 | 第七期 | 第七期开工时把「最近 3 个 Run、启动补清理、清理失败只记日志」写入 `storage.md` | 第七期 T1 |
| D7 | `getTranscript` 过滤工具消息 | 第三期 UI / 第七期审阅 | 保留为 v1 产品取舍，详见 §4；写入 `rpc-communication.md` §5.4 | 已完成（文档） |
| D8 | `getTranscript` 消息 id 从 0 起算，与落盘稳定 id 不一致 | 第八期 L3 断言 | 已改为 `index + 1` 并更新测试 | 已完成（L0 修正） |
| D9 | 无集中日志 redact 工具 | 安全 | 当前配置路径不写日志，R1 已禁止打印密钥；新增日志时在 logger 层脱敏 | 后续迭代 |

## 4. 历史流水裁剪决策（D7）

**结论：保留过滤，是有意的 v1 产品取舍，不是临时简化。**

- 历史视图定位为「回看对话」，只读展示 `user` / `assistant` 文本；工具调用、工具结果与空消息不进入。
- 完整 Run 数据仍在 `sessions/<id>/runs/<runId>.json`；工具轨迹审阅属于第七期的 diff / 逐文件审阅面板，
  不在历史列表里提前做一套半成品。
- 避免把历史回放与确认/副作用语义耦合：历史中的工具卡片若可交互，会让人误以为可以恢复执行。
- 若未来要补：需把 `TranscriptMessage` 扩展为文本/工具调用的判别联合，`getTranscript` 映射 tool 消息与结果，
  Web 增加只读工具卡片与测试；预计 1–2 人日，且会与第七期审阅面板产生重复，故不建议在第三期补。

## 5. 变更双同步

- `systems/` 已回填：[storage.md](../../systems/storage.md) §8.4 / §10、
  [rpc-communication.md](../../systems/rpc-communication.md) §3 / §5.4 / §9。
- 变更记录：本文件；无 `open` 记录。
- 关联文档：[contracts/Agent.md](../../../../contracts/Agent.md)、[web/Agent.md](../../../../web/Agent.md)、
  [security-guidelines.md](../../../../../docs/engineering/security-guidelines.md) 已同步。
- D8 是 L0 实现纠错（设计正确、代码与稳定 id 约定不一致），不需要额外 `change.md`，随本次复审提交修正。

## 6. 质量闸门与遗留风险

- `pnpm check` 通过；无 `.skip` / `.only`；依赖边界六规则随 check 执行。
- 遗留风险：
  - 配置路径没有集中 redact 工具；当前无日志输出，若后续新增配置日志，必须先加脱敏。
  - D2/D4/D5 是「schema 已就绪、运行时注入/字段待接」的加法项，进入对应期次时必须先补，不能直接消费字段。
- 本轮补强：`sessionHistoryStore.test.ts` 8 项覆盖加载、选中、流水保留、新建会话、并发成功/失败过期响应防覆盖。

## 7. 复审

- 日期：2026-11-08
- 结论：**通过**。本期交付物与结束判定均有代码/测试证据；D3 已关闭，Web store 单测已补；
  其余偏差均有处置与落点，无 `open`；`systems/` 与记录已双同步。第四期未开工，待后续指令。
- 证据：`pnpm check` 全绿；`78d6d5f`（配置迁移与加密）、`f4cb98f`（明文残留核查）、
  `3c56abd`（Web 历史会话）；本轮修正（Run 往返 + store 单测）见 git log 最近一笔。
