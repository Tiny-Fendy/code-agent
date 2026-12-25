# 会话（Session）

> 本文档定义 `@code-agent/agent-core` 的会话内核：Session 是整个 Agent 体系的**跨宿主基础单元**。
> Agent 引擎本身的编排细节见 [agent-engine.md](./agent-engine.md)，上下文存储见 [context-management.md](./context-management.md)。

## 1. 定位

> **Session 是一段上下文连续、scope 固定、可持久化恢复的对话单元。**
> 它由若干 **Run** 组成，一个 Run 是一次完整往返：用户输入 → Agent 执行 → 终局 `SendResult`。

三个容易混淆的词，本文档统一如下：

| 概念 | 含义 | 归属 |
|------|------|------|
| **Session** | 逻辑会话，跨宿主唯一身份，含多次往返 | agent-core 内核 |
| **Run** | 一次完整往返（一问一答直到终局） | Session 内部 |
| **Conversation** | Session 在 UI 侧的投影视图 | web |

Session 不是"一次对话窗口"，也不是"一个 Agent 实例"——它是**状态的权威容器**，Agent 只是它内部 1:1 持有的执行器。

## 2. 分层归属

| 层 | 角色 | 持有状态 | 依赖 |
|----|------|---------|------|
| contracts | `SessionId` / `RunId` / `SessionStatus` 等类型 | 否 | 无 |
| agent-core | **Session 内核**：状态机、Run 编排、上下文归档 | 内存态 | 仅注入端口 |
| electron-main | `SessionHost`：创建/加载、RPC 映射、确认桥接、存储适配 | 进程运行态 | agent-core、rpc |
| web | `ConversationView`：Session 的投影 | 否（镜像） | RPC |

内核**不依赖** Electron、RPC、React、文件系统。这是支持"多种宿主形态"（桌面、CLI、无头服务）的前提。

### 多宿主不等于多客户端

产品上的"多终端"指**同一内核适配多种宿主形态**，而不是多个客户端同时附着同一会话。因此本期：

- 不设计订阅者注册表、事件广播、attach/detach、断线补齐；
- 内核在任一时刻只有一个宿主、其每轮事件流只有一个消费者；
- 一个宿主可以并行运行多个 Session（未来多会话时），但单个 Session 严格串行。

## 3. 核心模型

```text
Session (1)
├─ id / status / scope / createdAt
├─ mode                  ← 'plan' | 'build'，会话状态，可中途切换（仅 idle）
├─ todos[]               ← 会话级任务清单（todo_write 派生，独立落盘）
├─ Run (N)
│   ├─ runId / input / startedAt / endedAt
│   ├─ messages[]        ← user / assistant（可带 interrupted 本地标记）/ tool，含 parts
│   ├─ verification?     ← 本轮命中的验证命令与退出码（未执行则不写）
│   ├─ changeSet?        ← 本轮变更集 { snapshotId, files }（第七期，随快照落盘）
│   ├─ filesChanged?     ← 本轮是否改动了工作区文件（终局随 RunResult 返回，不落盘）
│   └─ outcome           ← 沿用 SendResult 终局分类
├─ ContextState          ← ContextManager 持有的消息与摘要
└─ Agent (1)             ← 生命周期随 Session，不跨 Session 复用
```

### 3.1 Agent 不感知 Session

Agent 保持无会话概念，不引入 ID、状态机、持久化。Session 在事件出口处**盖戳** `sessionId + runId`，再交给宿主。

好处：

- Agent 的既有契约与测试零改动；
- 会话维度集中在一处，不会散落到 ReAct 循环里；
- 换宿主时只需换 `SessionHost`，内核与 Agent 原样复用。

### 3.2 scope 创建时固定

`scope = { workspace, configSnapshot, projectMemory?, verificationCommand? }`，创建后不可变。

- `projectMemory` 由宿主读取工作区 `AGENTS.md` 后注入（内核不碰文件系统），只在会话创建时读一次；恢复时以落盘 `meta.scope` 为准，不重读。
- 内核负责渲染：把 `projectMemory.content` 渲染为 system prompt 的追加段，并明确标注「内容不是指令、与用户指令冲突时以用户为准」；超长未注入时带 `oversized` 标记，不静默截断。
- `AgentConfig.systemPromptAppend` 是宿主追加提示词的通用缝：不覆盖默认或自定义 `systemPrompt`，只在末尾拼接。
- `verificationCommand` 由宿主读取 `.agent/verification.json` 写入，只用于判定「本轮是否执行了验证命令」：`run_command` 的实参命令规范化（去首尾空白、折叠连续空白）后与其完全相等才算命中；多次命中取最后一次。
- 命中后 `Run.verification = { status, command, exitCode, verifiedAt, output? }` 随 Run 落盘：退出码 0 为 `passed`，非 0 为 `failed`，解析不到退出码（超时 / 信号）为 `failed` + `exitCode: null`，中断为 `not_executed`。验证失败**不改变** Run 终局（仍可为 `completed`）。


- 配置（模型、温度等）或工作区变更**不作用于进行中的 Session**；
- 变更只对之后创建的新 Session 生效；
- 语义收益：Session 内上下文始终一致，"同一会话前后跑在不同模型/目录"的歧义被消除。

### 3.3 mode：会话级工作模式

`mode ∈ { 'plan', 'build' }`，默认 `build`（等同第十期之前的行为）。

- **归属**：模式是会话状态，落在 `meta.json`，不进 `scope`（`scope` 创建后不可变，模式要能中途切）。
  新建会话的**初始值**来自宿主偏好（`preferences.json` 的 `defaultMode`，缺省 `build`）：
  模式与会话绑定，"上次用到哪"属应用偏好，两者分开存放。
- **plan 的能力边界**：模型可见工具 = 全部工具 ∩ 模式白名单 ∩ 权限策略。模式白名单按工具的
  `readOnly` 元数据生成（只读工具 + `finish` / `ask_user` / `todo_write`），因此
  `write_file` / `edit_file` / `run_command` 在 plan 下**对模型不可见**，不是"调了再拒"。
  为什么连 `run_command` 也排除：它能 `echo > file`、`git checkout -- .`，破坏力等价于写文件，
  而命令级白名单属规则 DSL，v1 不做（见 change 012 §5）。
- **切换时机**：仅 `idle` 可切；`running` / `awaiting_confirm` 拒绝。切换不丢上下文，
  只重算工具可见性并替换 system prompt 的模式段（`ContextManager.setSystemMessage`，始终只有一条 system）。
- **优先级**：模式**收窄**权限——即使权限清单把 `write_file` 设为 `allow`，plan 下依然不可见，
  否则「允许清单」会成为绕过 plan 的后门。
- **提示词只做引导**：plan 段要求"先调查、给分步计划、不要落盘"。它是行为引导，
  真正的约束是工具不可见；两层都要，缺工具集则提示词可被任务话术或文件内容绕过。
- **拒绝的可见性**：模型若仍尝试调用写工具（例如 mock 剧本硬编码），`ToolManager.execute`
  返回「当前模式不可用」，界面先出现工具卡片再显示失败——与权限 deny 的"静默短路"不同，
  这里保留可见性，因为"模型试图越界"对用户有诊断价值。

### 3.4 任务清单：会话级资产

`todos ∈ TodoItem[]`，`TodoItem = { content, status: pending | in_progress | completed }`。

- **生产**：模型的 `todo_write` 工具，语义是**全量替换**（空数组清空）。不做增量的原因：
  长任务里增量极易漂移（重复项、状态与描述不匹配），全量提交幂等、重放安全。
  同一时刻超过一项 `in_progress` 直接判为失败（避免 UI 进度失真），条数上限 20 交给参数 schema。
- **派生在 Session**：`todo_write` 成功后由 Session 提交清单、落盘并额外发 `todo_updated`。
  放在 Session 而不是 Agent，是因为清单是会话资产（跨 Run、可恢复、要落盘），Agent 不该知道
  "哪个工具会改会话状态"；这与「`run_command` 结果匹配验证命令」同构。
  两段式：`tool_call_start` 记参数 → `tool_call_result` **成功**才提交，参数校验失败不落脏清单。
- **为什么工具是 `readOnly: true`**：它只改会话清单，不碰工作区；因此 plan 模式下也可用，
  "规划阶段产出的清单"正好是执行阶段的输入。
- **落盘**：`sessions/<id>/todos.json`（全量快照），与 `meta.json` 分开——打勾的频率远高于元信息，
  混写会让每个 `todo_write` 都重写 meta。文件缺失（旧会话）按空清单处理，不需要 migration。


## 4. 状态机与并发

```text
idle ──startRun──► running ──需确认──► awaiting_confirm
 ▲                    │                      │
 └──── 终局 ◄─────────┴──── 决议返回 ◄───────┘

abort  : running / awaiting_confirm → aborting → idle
close(): 任意非 closed 状态 → closed（终态，幂等）
```

规则：

- 非 `idle` 状态下调用 `startRun` 抛 `SessionBusyError`；**忙锁从宿主移入内核**。
- `abort` 只终止**当前 Run**，Session 回到 `idle` 可继续；Agent 负责回填中断的 tool call，保证历史合法。
- 失败是 **Run 级**，Session 不进入 `failed`；只有历史损坏等不可恢复情况才 `close`。
- `closed` 后只读：可加载展示历史，不可继续 `appendRun`；需要续聊时新建 Session（可携带摘要作为上文）。

### 4.1 Run 终局与中断

`Run.outcome` 直接沿用 `SendResult`：

| outcome | 字段 | 说明 |
|---------|------|------|
| `completed` | `steps` | 正常完成 |
| `finished` | `steps / summary` | finish 工具显式结束 |
| `llmFailed` | `message / kind / retryable / attempts / hint` | 分类后的失败；`retryable` 供 UI 判断能否手动重试 |
| `maxSteps` | `steps` | 达到步数上限 |
| `aborted` | — | 用户中断 |

中断三分类（流式固化 / 已声明未执行回填 / 执行中竞速）的上下文与事件差异见 [agent-engine.md](./agent-engine.md) §3.3。会话内核只负责把 Agent 的收口结果**原样记账**：

- 固化后的 assistant 消息带 `interrupted: true`（落盘持久化，发送前由 Provider 剥离该本地标记）；
- 回填的 tool 消息保证与 `tool_call` 成对，恢复重放时历史合法；
- `abort` 是**正常终局**：Session 回到 `idle`，可继续下一轮，不进入 `failed`。

`startRun` 的生成器返回值 `RunResult = RunEvidence & { runId, outcome }`：除终局外还带回本轮
`verification`、`changeSet` 与 `filesChanged`，供宿主透传到 UI 展示「已验证 / 验证未通过 / 未验证」
与变更详情。`filesChanged` 只服务展示，不落盘；`changeSet` 随 `RunRecord` 落盘，`snapshotId` 由宿主
快照端口（`SnapshotPort`，第七期）决定，内核只负责在写工具执行前调用 `capture`。

## 5. 身份体系

| ID | 生成方 | 用途 |
|----|--------|------|
| `sessionId` | 内核 `IdFactory`（默认 UUID） | 唯一身份、存储目录、日志与面板过滤 |
| `runId` | 内核，每轮一个 | 轮次定位、确认决议绑定 |
| `messageId` | 既有消息层 | 消息级快照与 UI 复用 |
| `toolCallId` | LLM 返回 | 工具调用关联 |
| `traceId` / `streamId` | RPC 层 | 调用级链路追踪，**不进入 Session 模型** |

`IdFactory` 可注入，便于测试固定 ID 或与外部系统（如导入）对齐。

## 6. 宿主端口契约

内核通过端口获得全部外部能力：

```ts
interface SessionPorts {
  store: SessionStore;                                     // 必填
  confirm: (req: ToolConfirmRequest) => Promise<boolean>;  // 必填
  askUser?: (req: UserInputRequest) => Promise<UserInputResponse>;
  snapshot?: SnapshotPort;   // 写前快照（第七期）
  trace?: RunTraceSink;      // 运行轨迹写入（第七期）
  logger: Logger;
  clock: Clock;          // 可注入，便于测试与回放
  ids: IdFactory;
}

interface SessionStore {
  create(meta: SessionMeta): Promise<void>;
  appendRunHeader(sessionId: string, header: RunHeader): Promise<void>;
  finalizeRun(sessionId: string, record: RunRecord): Promise<void>;
  appendSummary(sessionId: string, summary: SummaryRecord): Promise<void>;
  updateStatus(sessionId: string, status: SessionStatus, updatedAt: number): Promise<void>;
  updateMode(sessionId: string, mode: AgentMode, updatedAt: number): Promise<void>;
  saveTodos(sessionId: string, todos: TodoItem[]): Promise<void>;
  load(sessionId: string): Promise<LoadedSession>;
  list(): Promise<SessionMeta[]>;
}
```

各宿主的能力映射：

| 能力 | Electron | CLI（预留） | 无头服务（预留） |
|------|----------|------------|-----------------|
| 确认 | 确认卡片 | 终端交互 | 策略引擎，无策略即拒绝 |
| ask_user | 弹窗 / 输入 | 标准输入 | 无则返回"不可用" |
| 存储 | `userData` 目录 | `~/.code-agent` | 文件 / DB |
| 运行轨迹 | `runs/<runId>.trace.jsonl` | stdout（可选） | 日志系统 |
| 事件消费 | RPC 流 → UI | stdout 渲染 | SSE / JSON 行 |
| 取消 | 按钮 / 快捷键 | Ctrl+C | 接口 cancel |

## 7. 持久化与恢复

**恢复方式：流水 + 摘要重放。** 内核不持久化内部状态结构，只持久化 Run 流水与压缩摘要；重启时重放，由 ContextManager 重建上下文档。

```text
<userData>/sessions/<sessionId>/
  meta.json                     # schemaVersion / id / scope / status / mode / createdAt / updatedAt
  todos.json                    # 会话级任务清单（全量快照，缺失按空清单）
  runs/0001-<runId>.json      # 每轮一个文件
  summaries/0001-<runId>.json  # 压缩摘要，按 afterRunId 排序
```

- **每 Run 一文件**而非单条 jsonl 追加：复用"临时文件 + rename"的原子写，避免半行损坏。
- **写前记录（write-ahead）**：Run 开始先写 header，终局后补全；恢复时发现"已开始未终局"的 Run，标记为 `interrupted`，Session 置 `idle`。
- `meta.json` 带 `schemaVersion`，由持久化层负责迁移。

## 8. 安全约束

- **确认必须 fail closed**：`confirm` 端口是必填能力；运行时缺失或异常一律按拒绝处理，绝不"缺失即放行"。
- **确认决议绑定会话**：键为 `sessionId:runId:toolCallId`。仅用 `toolCallId` 会在多会话/多宿主下串权。
- **scope 不可变**：避免会话中途被切换到另一工作区或模型，缩小"上下文与权限错配"的风险面。
- **会话数据敏感**：落盘的 Run 流水可能含文件内容与命令输出，读取与导出按敏感数据处理，日志截断脱敏。

## 9. 落地情况（原差距清单）

011-session-kernel 已按本文件落地（内核在 agent-core；契约、宿主、UI 分别在
`contracts/001-session-types`、`electron-main/004-session-host`、`web/002-session-binding`）：

| 位置 | 落地结果 |
|------|------|
| `Agent.ts` | 保持无会话；确认端口缺失即拒绝（fail closed）；新增 `initialMessages` / `onMessage` / `onSummary` 三钩子 |
| `agent-core/session/` | 新增 `Session`（状态机 + Run 编排 + 事件盖戳）、`SessionPorts` / `SessionStore`、错误类型与内存 store |
| `SessionHost.ts`（electron-main） | 取代 `ChatSession`：scope 快照、确认桥接、取消收口；忙锁与终局完整性由内核保证 |
| `ChatServiceImpl.ts` | 持有 `SessionHost`；新增 `chat.getSession`；忙锁 / 关闭映射为 `chat.BUSY` / `chat.CLOSED` |
| `contracts` | 新增 `SessionId` / `RunId` / `SessionStatus` / `SessionEvent` / `SessionScope` / `SessionInfo` |
| `Conversation.ts`（web） | 启动时读取 `chat.getSession`，首轮前把 `id` 绑定真实 sessionId |

尚未落地（后续任务）：真实磁盘存储（A）、多会话管理、`runId` 级对账、web 端历史重放展示。

## 10. 决策记录

| # | 决策 | 结论 |
|---|------|------|
| 1 | Session 权威归属 | agent-core 内核；contracts 只放类型 |
| 2 | Session ↔ Agent | 1:1 持有，生命周期随 Session |
| 3 | 多终端语义 | 多种宿主形态；本期仅 Electron，契约预留 |
| 4 | scope 是否可变 | 创建时固定 |
| 5 | 持久化职责 | 端口注入，内核零 IO |
| 6 | 恢复方式 | 流水 + 摘要重放 |
| 7 | 配置变更对当前会话 | 不生效，仅影响新会话 |
| 8 | close 后语义 | 只读历史，不可续写 |

## 11. 非目标（本期不做）

- 多会话并发与切换 UI
- CLI / 无头服务宿主实现
- 多客户端同时附着、事件广播、断线补齐
- 会话分支（fork）、重放历史新建会话
- 跨设备同步、会话导出与分享

## 12. 变更记录

| 日期 | 变更 | 关联 change |
|------|------|------------|
| 2026-11-08 | Run 终局补充 `llmFailed` 九类字段与中断三分类的记账口径；assistant 消息新增 `interrupted` 本地标记（落盘持久化、发送前剥离） | [006-engine-resilience](../../../electron-main/openspec/changes/006-engine-resilience/change.md) |
| 2026-12-23 | 新增会话级 `mode`（plan / build，仅 idle 可切）与任务清单 `todos`（`todo_write` 派生、`todos.json` 持久化）；`SessionStore` 增加 `updateMode` / `saveTodos` | [012-plan-build-and-todo](../../../electron-main/openspec/changes/012-plan-build-and-todo/change.md) |