# 持久化与存储子系统

> 主进程侧的落盘方案：路径分区、原子写、会话存储、schema 与迁移。
> 代码位于 `packages/electron-main/src/store/`。

状态：存储地基（`StoragePaths` / `JsonFileStore` / schema / migration）、`JsonSessionStore`、
`ConfigServiceImpl` 迁移与 apiKey 加密、`SessionHost` 接入均已落地。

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
├── permissions.json                      # 第九期起：工具名 allow / deny 清单
├── preferences.json                      # 第十一期：界面偏好（defaultMode）
├── logs/                                 # 第七期：运行日志（JSONL，按大小/天数轮转）
└── sessions/<sessionId>/
    ├── meta.json                         # 含 mode（plan / build，缺失按 build）
    ├── todos.json                        # 第十期：会话级任务清单（全量快照）
    ├── runs/<runId>.json                 # 按 Run 独立文件，避免追加日志撕裂
    ├── runs/<runId>.trace.jsonl          # 第七期：运行轨迹（一 Run 一文件，边跑边追加）
    ├── summaries/<summaryId>.json
    └── snapshots/                        # 第七期：一轮一目录
        └── <runId>/<相对路径>             # 写前原内容；保留最近 3 个 Run
```

所有路径只由 `StoragePaths` 生成。会话 / Run / 摘要 ID 会做片段校验（`[A-Za-z0-9_-]+`），
拒绝 `..`、路径分隔符等输入，避免拼接出目录之外的路径。

**快照保留策略（第七期）**：按会话保留最近 **3 个 Run** 的 `snapshots/<runId>/`；
新 Run 开始时清理更早目录，启动时补一次清理（处理异常退出残留）；
同一文件在一轮内只保留写前首份。清理失败只记日志，不阻塞写入。

**轨迹与日志保留（第七期 7.8）**：

- `runs/<runId>.trace.jsonl` 按会话保留最近 **50 个 Run**；新 Run 开始时与启动时各清理一次。
  只删除轨迹文件，`runs/<runId>.json` 的 Run 记录不删。
- `logs/app-YYYYMMDD.jsonl` 保留 **7 天**，且总大小不超过 **15MB**；单文件超过 5MB 切换分片
  `app-YYYYMMDD-<n>.jsonl`，清理时先按天数、再按最旧优先删除。
- 轨迹只写结构元数据（Step / 工具状态 / 耗时 / 字符数），日志默认脱敏且不记录工具参数与输出正文；
  两者都不承载恢复，失败只记日志。

---

## 3. 分层

| 层 | 职责 |
| --- | --- |
| `StoragePaths` | 根目录可注入的路径计算；测试与演练必须指向临时目录 |
| `JsonFileStore` | 单文件读写：tmp + fsync + rename、`.bak` 轮转、损坏回退、残留 tmp 清理、同路径写入串行化 |
| `JsonSessionStore` | 在 `JsonFileStore` 上实现 `SessionStore` 端口，负责 meta、Run、摘要与自愈 |
| `ConfigServiceImpl` | 在 `JsonFileStore` 上读写 `config.json`；经 `SecretCodec` 加解密 apiKey，并暴露 `ConfigStatus` |
| `SecretCodec` / `ElectronSecretCodec` | 密钥编解码端口与 Electron `safeStorage` 实现；只有后者 import electron |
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
- **崩溃现场（第七期）**：`runs/<runId>.trace.jsonl` 边跑边追加，正常结束写 `end`；
  读取时以 Run 记录为准：有 `outcome` 判为 `complete`；没有 `outcome` 且轨迹无 `end` 判为 `crashed`；
  没有轨迹文件判为 `missing`。崩溃只做只读推导，不改写 RunRecord、不参与恢复，
  与上面的 `status:'interrupted'` 恢复语义相互独立。
- **轨迹边界与 fsync**：`run_start` / `step` / `tool_end` / `end` 写盘后 `fsync`，
  崩溃最多丢最后几行；写入按 Run 文件串行，保证行顺序与事件顺序一致。
  读取最多返回最近 200 条并标记 `truncated`，避免超长 Run 拖垮渲染侧。
- **中断轮次只保留元信息（有意取舍，不是遗漏）**：崩溃轮次在磁盘上只有 header，
  恢复后保留 `runId / index / input / startedAt`，消息内容为空并以 `interrupted` 标记，
  不追加半截消息。理由：
  - 这一轮本来就已经中断，残缺对话比"只有用户输入、没有助手输出"更容易误导阅读；
  - 增量追加消息会带来写放大，并引入"哪些部分消息算数、与终局补全如何竞态"的复杂失败语义。
  用户可见表现：历史中该轮显示原始输入与中断状态，没有部分助手输出；下一轮从干净上下文开始。
  若未来要求保留半截输出，需按变更机制另立方案并评估写放大，不能直接在恢复逻辑里补。
- **`StoredMessage.interrupted` 是本地标记**：用户主动中断时由 Agent 写入 assistant 消息，
  加载时原样恢复；发送给模型前由 Provider 剥离，不进入请求体。与崩溃恢复的 `status:'interrupted'` 不是同一概念：
  前者是"这一轮已正常记账，但内容被用户中断"，后者是"这一轮没有终局记录"。
- **meta 自愈**：`runCount` 取 meta 与全部 Run `index` 的最大值；`updatedAt` 取 meta、Run、摘要三者的最大值。
  因此"header 已写、meta 未写"的崩溃不会造成计数漂移。
- 运行时消息在落盘时带稳定 id（`<runId>:m<序号>`），加载时去掉 id 还原为 `ChatMessage`。

---

## 7. schema 与迁移

- 每个文件顶层带 `version`，无版本视为 0。
- v1 一次定全：`Run` 预留 `verification?` / `changeSet?`，outcome 预留九类错误字段，
  后续期次只做加法；必须改结构时新增 migration，不在落盘层另开一套。
- 迁移链按 `from → to` 连续执行；重复起点、缺档、降级、迁移后版本未同步都会显式报错。
- config 使用独立迁移链 `CONFIG_MIGRATIONS`（与会话文件共用 `runMigrations` 机制）：
  0 → 1 把旧明文 `api.apiKey: string` 包成带标记结构并补 `version`。

---

## 8. 配置持久化与 apiKey 加密

`config.json` 的 v1 形状：

```json
{
  "version": 1,
  "api": {
    "baseUrl": "https://api.openai.com/v1",
    "apiKey": { "scheme": "safeStorage", "value": "<base64 密文>" },
    "model": "gpt-4o-mini",
    "temperature": 0.7,
    "maxTokens": 4096
  }
}
```

`scheme` 是唯一可信标记，不靠内容猜测：

| scheme | 含义 | 读取行为 |
| --- | --- | --- |
| `safeStorage` | safeStorage 密文（base64） | 解密成功得到明文；失败则 apiKey 置空、状态 `unreadable` |
| `plain` | 明文（加密不可用时的降级） | 直接使用；下次保存时若加密可用则改写为密文 |

### 8.1 旧明文配置如何被接管

- 读取旧文件（无 `version`，`api.apiKey` 为 string）时先跑 0 → 1 迁移，在内存中还原出原 apiKey，
  **不要求用户重新填写**。
- 若 `isEncryptionAvailable()` 为 true 且 Key 非空，加载后立即原地改写为密文：
  先写 `config.json.bak`、再写 `config.json`，两次写入都关闭自动轮转，
  避免旧明文被轮转成 `.bak` 后继续留在磁盘上。
- 改写失败不阻断启动：配置仍可读，状态保持 `plaintext` 并带 `detail` 说明，下次保存会重试。
- 已关闭的 `.bak` 轮转只用于显式写入的备份内容；配置写入始终由 `ConfigServiceImpl` 自己决定备份内容。

### 8.2 加密不可用与密文损坏

- `isEncryptionAvailable() === false` 时保存回退 `scheme: 'plain'`，并通过 `getStatus()` 返回
  `{ encryptionAvailable: false, apiKeyStorage: 'plaintext' }`；设置页必须显式警告，不允许静默降级。
- 加密可用但加密调用抛错时 **直接失败**，不写明文。
- 磁盘上是 `safeStorage` 密文但当前无法解密（环境变化 / 密文损坏）时：
  apiKey 置空、状态 `{ apiKeyStorage: 'unreadable', detail }`，且不覆盖原文件——
  绝不把密文当明文发给模型。
- 主文件与 `.bak` 均损坏时沿用既有行为：启动回落默认配置、不阻断；状态标 `unreadable` 并带说明。

### 8.3 写入语义

- `set()` 先成功落盘再更新内存缓存；写失败时缓存保持旧值，避免内存与磁盘悄悄分叉。
- `getStatus()` 随 `ConfigService` 契约暴露，Web 设置页据此显示三类提示：
  密文不可读（error）> 加密不可用（warning）> 明文待加密（info）。

### 8.4 apiKey 明文残留核查（已验证）

结论：**加密可用时，迁移完成后 `userData` 下不存在 apiKey 明文副本**；
仅当 `safeStorage` 不可用时，按显式降级保留 `scheme: 'plain'` 明文，并由设置页告警。

| 位置 | 是否可能残留明文 | 依据 |
| --- | --- | --- |
| `config.json` | 否 | 旧文件读入内存后编码为密文，再以 tmp + rename 原子覆盖；旧版只写这一个文件（`fs.writeFile`，无 `.bak` / tmp） |
| `config.json.bak` | 否 | `persist()` 每次先以同一份密文文档写 `.bak`，且两次写入都关闭自动轮转，旧明文不会被轮转进备份 |
| `config.json.tmp-*` | 否 | tmp 内容来自已编码文档（密文）；进程异常残留由下一次写入的 tmp 清理逻辑删除 |
| `config.json.bak.tmp-*` | 否 | 同上，内容为密文 |
| `permissions.json` | 否 | 第九期起由 `PermissionsServiceImpl` 写入：只含工具名字符串，原子写 + `.bak` 轮转（方案见 [permissions.md](./permissions.md)） |
| 会话目录 | 否 | `SessionHost.buildOptions()` 的 `configSnapshot` 只含 model / baseUrl / 温度等非敏感字段，apiKey 明确剔除；消息只含用户主动输入的内容 |
| 渲染进程持久化 | 否 | Web 侧无 `localStorage` / `sessionStorage` / `indexedDB` 写入；API Key 只在设置表单内短暂持有 |
| 系统层旧数据块 | 不在应用控制范围 | APFS 快照、Time Machine、文件系统日志可能保留被删除的旧块；应用目录内无可访问副本 |

自动化守护：`ConfigServiceImpl.test.ts` 的「迁移完成后配置目录内不存在 apiKey 明文副本」
会递归扫描临时目录，覆盖主文件、`.bak` 与人为放置的 tmp 残留。

---

## 9. 测试策略

- 所有写盘测试使用 `fs.mkdtemp` 临时目录，禁止读写真实 `userData`。
- `sessionStoreContract.testkit.ts` 定义同一组 `SessionStore` 契约用例，
  `InMemorySessionStore` 与 `JsonSessionStore` 各跑一遍，防止两套语义漂移。
- 磁盘特有行为（分区创建、写失败、自愈、并发串行化、旧文件迁移）放在 `JsonSessionStore.test.ts`。
- `JsonFileStore` 的故障注入覆盖：tmp 残留、截断/非法 JSON、`.bak` 缺失或损坏、rename 失败、并发写。
- config 加密使用注入的假 `SecretCodec`，不接触系统钥匙串；必须覆盖三种场景：
  旧明文配置被接管（读得出、原地改写密文、`.bak` 不残留明文）、加密不可用回退明文（状态显式可见）、
  密文损坏（apiKey 置空、`unreadable`、不覆盖原文件）。

---

## 10. 变更记录

- 2026-12：第七期开工：`snapshots/<runId>/<相对路径>` 承载写前原内容，按会话保留最近 3 个 Run；
  新 Run 开始与启动时清理更早目录。设计与任务见
  [changes/009-change-review-and-snapshot/change.md](../changes/009-change-review-and-snapshot/change.md)。
- 2026-12：第七期 7.8 落地：`TraceProjector` 在内核投影结构元数据，宿主 `RunTraceWriter` 追加
  `runs/<runId>.trace.jsonl` 并在边界 fsync，`WorkspaceRunTrace` 读取时推导
  `complete / crashed / missing`；`JsonlLogger` 输出 `logs/app-YYYYMMDD.jsonl` 并按 7 天 / 15MB 清理。
  设计与结果见 [changes/009-change-review-and-snapshot/change.md](../changes/009-change-review-and-snapshot/change.md)。
- 2026-11：第四期接入：`StoredMessage` 增加可选 `interrupted` 本地标记并随加载恢复；
  用户中断与崩溃中断的语义区分见 §5。复审记录见
  [changes/006-engine-resilience/change.md](../changes/006-engine-resilience/change.md)。
- 2026-11：第三期持久化与恢复落地（`JsonFileStore` / `JsonSessionStore` / config 加密）；
  apiKey 明文残留核查结论见 §8.4。期次复审与偏差清单见
  [changes/005-persistence-and-recovery/change.md](../changes/005-persistence-and-recovery/change.md)。
