# 持久化与存储子系统

> 主进程侧的落盘方案：路径分区、原子写、会话存储、schema 与迁移。
> 代码位于 `packages/electron-main/src/store/`。

状态：存储地基（`StoragePaths` / `JsonFileStore` / schema / migration）与 `JsonSessionStore` 已落地。
`ConfigServiceImpl` 迁移、apiKey 加密与 `SessionHost` 接入尚未开始。

---

## 1. 定位与边界

| 做 | 不做 |
| --- | --- |
| 定义 userData 下的全部路径分区 | 不感知业务语义（会话 / 配置由各自 store 解释） |
| 提供原子写、备份轮转、损坏恢复 | 不做跨进程文件锁 |
| 提供与内存实现语义一致的会话存储 | 不做多实例并发写协调 |
| 提供版本号与迁移入口 | 不在迁移中做 IO |

---

## 2. 目录布局

```
<userData>/
├── config.json
├── permissions.json                      # 只建分区，第九期使用
└── sessions/<sessionId>/
    ├── meta.json
    ├── runs/<runId>.json                 # 按 Run 独立文件，避免追加日志撕裂
    ├── summaries/<summaryId>.json
    └── snapshots/                        # 只建分区，第七期使用
```

所有路径只由 `StoragePaths` 生成。会话 / Run / 摘要 ID 会做片段校验（`[A-Za-z0-9_-]+`），
拒绝 `..`、路径分隔符等输入，避免拼接出目录之外的路径。

---

## 3. 分层

| 层 | 职责 |
| --- | --- |
| `StoragePaths` | 根目录可注入的路径计算；测试与演练必须指向临时目录 |
| `JsonFileStore` | 单文件读写：tmp + fsync + rename、`.bak` 轮转、损坏回退、残留 tmp 清理、同路径写入串行化 |
| `JsonSessionStore` | 在 `JsonFileStore` 上实现 `SessionStore` 端口，负责 meta、Run、摘要与自愈 |
| `schema` / `migrations` | v1 数据结构、版本识别、顺序迁移链；迁移只做纯结构变换 |

`JsonSessionStore` 不引入额外缓存：每次写操作都从磁盘读 meta、以数据文件为准计算后写回，
保证存储实例的状态始终等于磁盘状态。

---

## 4. 并发模型（重要）

- **单进程串行化**：`JsonSessionStore` 的全部写操作经一把进程内 `Mutex` 串行执行；
  `JsonFileStore` 对同一路径的写入另有独立串行链。
- **不支持多实例并发写**：同一 `userData` 目录只允许一个应用实例运行。
  两个实例同时写同一会话会互相覆盖，且不会报错——这是明确不支持的使用方式，不是待修复缺陷。
- 不引入跨进程锁：v1 是桌面单实例应用，加文件锁会带来锁残留与跨平台差异，收益不足。
- 读操作不加锁：单文件写入是原子替换，读到的要么是旧版本、要么是新版本，不会读到半截 JSON。

---

## 5. 失败语义

任何写失败都抛 `StoreWriteError`，绝不吞错或返回成功。写入顺序为**先数据文件、再 meta**。

| 操作 | 失败时磁盘状态 | 恢复行为 |
| --- | --- | --- |
| `create` | 可能留下空的分区目录，无 meta | `list` 跳过无 meta 的目录；按未知会话处理 |
| `appendRunHeader` | header 可能已落盘，meta 未更新 | `load` 按 runs 重新计算 `runCount` / `updatedAt`，该轮以 `interrupted` 收口 |
| `finalizeRun` | 保留 header，终局记录未写入 | 同上，按 `interrupted` 收口，不伪装成完成 |
| `appendSummary` | 摘要文件可能已落盘，meta 未更新 | `load` 以摘要的 `createdAt` 修正 `updatedAt` |
| `updateStatus` | meta 保持旧值 | 抛错由调用方处理；不会出现"内存已改、磁盘没改却报告成功" |

读取到损坏文件抛 `StoreCorruptError`：主文件损坏先回退 `.bak` 并写回；备份缺失或同样损坏时
携带两份解析错误，不静默跳过。

---

## 6. 恢复语义

- **写前 header**：`appendRunHeader` 先把 `runs/<runId>.json` 写入（无 `outcome` / `endedAt`），
  再更新 meta。进程在任意时刻崩溃，最多丢失当前轮的终局补全，不会丢失"这一轮已开始"的事实。
- **未终局即中断**：加载时 `outcome` 或 `endedAt` 缺失的 Run 一律返回
  `{ outcome: { status: 'interrupted' }, endedAt: startedAt, messages: [] }`。
- **中断轮次只保留元信息（有意取舍，不是遗漏）**：崩溃轮次在磁盘上只有 header，
  恢复后保留 `runId / index / input / startedAt`，消息内容为空并以 `interrupted` 标记，
  不追加半截消息。理由：
  - 这一轮本来就已经中断，残缺对话比"只有用户输入、没有助手输出"更容易误导阅读；
  - 增量追加消息会带来写放大，并引入"哪些部分消息算数、与终局补全如何竞态"的复杂失败语义。
  用户可见表现：历史中该轮显示原始输入与中断状态，没有部分助手输出；下一轮从干净上下文开始。
  若未来要求保留半截输出，需按变更机制另立方案并评估写放大，不能直接在恢复逻辑里补。
- **meta 自愈**：`runCount` 取 meta 与全部 Run `index` 的最大值；`updatedAt` 取 meta、Run、摘要三者的最大值。
  因此"header 已写、meta 未写"的崩溃不会造成计数漂移。
- 运行时消息在落盘时带稳定 id（`<runId>:m<序号>`），加载时去掉 id 还原为 `ChatMessage`。

---

## 7. schema 与迁移

- 每个文件顶层带 `version`，无版本视为 0。
- v1 一次定全：`Run` 预留 `verification?` / `changeSet?`，outcome 预留九类错误字段，
  后续期次只做加法；必须改结构时新增 migration，不在落盘层另开一套。
- 迁移链按 `from → to` 连续执行；重复起点、缺档、降级、迁移后版本未同步都会显式报错。

---

## 8. 测试策略

- 所有写盘测试使用 `fs.mkdtemp` 临时目录，禁止读写真实 `userData`。
- `sessionStoreContract.testkit.ts` 定义同一组 `SessionStore` 契约用例，
  `InMemorySessionStore` 与 `JsonSessionStore` 各跑一遍，防止两套语义漂移。
- 磁盘特有行为（分区创建、写失败、自愈、并发串行化、旧文件迁移）放在 `JsonSessionStore.test.ts`。
- `JsonFileStore` 的故障注入覆盖：tmp 残留、截断/非法 JSON、`.bak` 缺失或损坏、rename 失败、并发写。
