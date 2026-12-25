# Code Agent

> AI 代码开发助手桌面软件 — 学习实战项目

## 项目简介

这是一个学习性质的 Agent 开发项目，目标是从零搭建一个桌面端代码助手，对标 Claude Code / TRAE Work 的编程核心功能。

- **性质**：学习实战，非商业化产品
- **协作方式**：个人独立开发，无多人协作场景
- **技术栈**：TypeScript + Vite + Electron + React + Ant Design
- **核心学习目标**：Agent 引擎（ReAct 循环）、工具系统、上下文管理

## 文档

| 文档 | 说明 |
| --- | --- |
| [文档入口](./docs/README.md) | docs 目录职责、权威层级与归档只读约定 |
| [PRD 需求文档](./docs/archive/phase1/prd.html) | 第一期产品需求、功能范围、竞品分析 |
| [技术方案](./docs/archive/phase1/tech-design.html) | 第一期架构设计、包结构、技术选型 |
| [第二期规划](./docs/planning/phase2-outline.md) | 第二期地基任务 A–E 的目标、范围与推进顺序 |
| [v1 交付分期](./docs/planning/v1-delivery-plan.md) | 第三期起的期次、依赖顺序、结束判定与决策记录 |
| [变更管理机制](./docs/planning/change-management.md) | 偏离方案时的记录、期次复审、后续前提复盘与双同步规则 |
| [安全编码规范](./docs/engineering/security-guidelines.md) | 安全红线、Electron/IPC/文件/命令/Agent/网络/前端安全细则与合入清单 |

## 安全红线（最高优先级）

**安全是本项目的最高优先级，高于功能、性能与进度。** 任何任务在提出方案时，必须先回答"这个方案是否存在安全风险"，
未完成安全评估的方案不得进入实现。发生冲突时一律安全优先，不允许以"先跑通再说"为由降低安全基线。

强制执行的要求：

1. **先评估，再动手**：每个任务开工前明确信任边界、新增外部输入、新增能力、最坏后果与缓解措施（细则见安全编码规范 §2）。
2. **不降低基线**：禁止为调试或赶进度关闭 `contextIsolation`、开启 `nodeIntegration`、擅自关闭 `sandbox`、放宽路径校验、跳过工具确认、放宽 CSP。
3. **零信任输入**：用户输入、LLM 输出、工具结果、文件内容、网页内容、第三方依赖全部按不可信数据处理；模型输出是数据，不是指令。
4. **默认拒绝**：校验失败、状态未知、异常未分类时一律拒绝执行；确认回调缺失时默认拒绝破坏性操作。
5. **发现即修**：发现既有代码存在安全缺陷时先修复，再继续新功能；安全修复必须附带回归测试。
6. **明确责任**：安全相关改动必须在提交说明或 PR 描述中写明风险评估结论。

**不可妥协的安全红线（违反即阻断合入）**：

- 禁止提交或打印密钥、凭据（R1）
- 禁止关闭 Electron 安全开关或向渲染进程暴露原始 Node / Electron 能力（R2、R3）
- 禁止 `eval`、`new Function`、动态执行不可信内容（R4）
- 禁止渲染未净化的 HTML（R5）
- 禁止绕过路径守卫写入项目根之外（R6）
- 禁止未经确认执行写文件 / 改文件 / 执行命令等破坏性操作（R7）
- 禁止无白名单、无校验的 IPC 调用（R10）
- 禁止无约束的网络访问（R11）
- 禁止遗留调试后门（R12）

完整条目、判定标准与检查清单见 [安全编码规范](./docs/engineering/security-guidelines.md)。

## 项目结构

Monorepo（pnpm workspace）：4 个业务包（`packages/`）+ 2 个通用基础库（`libs/`）。

```
packages/
├── contracts/           # 共享契约与类型（所有业务包共用）
├── agent-core/          # ⭐ Agent 核心引擎（ReAct / 工具 / 上下文 / LLM）
├── electron-main/       # Electron 主进程 + preload 入口（窗口 / 启动编排 / 本地服务）
└── web/                 # React 前端（渲染进程 UI）

libs/
├── rpc/                 # RPC 通信机制包（protocol / main / preload / renderer / mock / inspector）
└── fetch-sse-client/    # 通用 SSE 流式请求库（三层超时 / 取消 / 重连 / 错误分类）
```

**依赖关系**（箭头表示依赖方向）：

```
web ──────────────→ contracts, rpc
electron-main ────→ contracts, rpc, agent-core
agent-core ───────→ contracts, fetch-sse-client
```

`@code-agent/rpc` 只把 `electron` 声明为**可选 peerDependency**（仅 `main` / `preload` / `inspector` 子路径需要），
`protocol` / `renderer` / `mock` 三个子路径保持零平台依赖。

## 快速开始

### 环境要求

- Node.js >= 18
- pnpm >= 8

### 安装依赖

```bash
pnpm install
```

### 开发模式

```bash
pnpm dev
```

该命令会：

1. 按依赖顺序构建基础包：`rpc` → `contracts` → `fetch-sse-client` → `agent-core`
2. 启动 electron-vite dev（渲染层 Vite dev server + Electron 主进程）

> 开发态默认由 `CODE_AGENT_MOCK_SCRIPT=dev/mock-script.json` 驱动 Mock LLM（electron-main 的 dev 脚本），
> 不消耗真实 token。剧本按固定话术切换场景（基础流程、错误重试、流式中断、工具中断、工具拒绝、提问、长输出等），
> 发送其他内容会返回话术菜单；确认允许/拒绝、ask_user 选项会通过分支节点产生不同的后续剧本。
>
> 覆盖「只能手工看」的三条演示线：
> - **会话恢复**：发送「会话恢复」→ 在工作区根写入 `restore-demo.md` → 退出应用再启动，
>   历史列表应列出该会话且打开为只读，Run 详情能看到变更与轨迹；
>   注意 dev 启动时工作区默认是 `packages/electron-main`（未打开项目时回退 `process.cwd()`），
>   想在仓库根看到文件，先在应用内打开仓库根目录作为工作区；
> - **项目记忆**：发送「项目记忆」→ 读取 `AGENTS.md`。剧本是假模型，只能证明记忆文件可读，
>   **system prompt 注入需用真实模型验证**；
> - **压缩演示**：发送「压缩演示」→ 长输出把上下文推过 `maxTokens × 0.8`，
>   运行页签应出现「压缩」记录；若设置里把 `maxTokens` 调大很多可能不触发，此时以一句摘要收尾；
> - **工具权限**：设置 → 管理工具权限，把 `write_file` 设为「允许（跳过确认）」后发写文件任务，
>   应不再弹确认；改为「禁用」后当前会话再调用会得到「已被权限策略禁用」，新会话里模型看不到该工具。
>   规则落在 `<userData>/permissions.json`，方案见 [systems/permissions.md](./packages/electron-main/openspec/systems/permissions.md)。
> - **Plan / Build 与任务清单**：输入框左侧切到 `Plan` 后发送「计划模式」话术，
>   模型尝试写文件会被拦下并改为输出方案（写工具在 plan 下不可见）；切回 `Build` 后能力恢复。
>   发送「任务清单」话术，`todo_write` 两次全量替换后左侧出现「任务 1/3 · 进行中 1」，点击可看三态；
>   清单落在 `sessions/<id>/todos.json`，重启或恢复会话后仍在。
>   方案见 [systems/session.md](./packages/agent-core/openspec/systems/session.md) §3.3 / §3.4。

### 构建

```bash
pnpm build
```

### 类型检查

```bash
pnpm typecheck
```

### 测试

根目录没有统一测试脚本，按包运行：

```bash
pnpm --filter @code-agent/agent-core test
pnpm --filter @code-agent/electron-main test
pnpm --filter @code-agent/web test
pnpm --filter fetch-sse-client test
pnpm --filter @code-agent/rpc test
```

## 开发路线

- [x] 第一期：基础能力落地
  - 工程搭建（Monorepo + 构建链）
  - 对话链路（SSE 流式输出 + 聊天 UI + 停止 / 重试 / 工具确认）
  - Agent 引擎与工具系统（ReAct 循环、9 个内置工具、TypeBox 参数校验）
  - 上下文管理（Token 预算与摘要压缩）
  - RPC 通信机制（单通道 dispatch + 类型化客户端 + mock）
  - RPC 可观测性（Inspector：协议层 traceId + 独立面板窗口）
- [ ] 第二期：地基完善（规划见 [docs/planning/phase2-outline.md](./docs/planning/phase2-outline.md)）
  - [x] E RPC Inspector —— 已在 `libs/rpc` 落地
  - [ ] A 持久化基础设施（存储抽象 / 原子写 / 迁移链 / 数据分区）
  - [ ] B Agent 引擎健壮性（AbortController 全链路 / LLM 错误分类与重试 / 会话状态机）
  - [ ] C 工具元数据与安全模型（readOnly / destructive / requiresConfirmation / 模式白名单）
  - [ ] D 权限引擎（规则 DSL / deny > ask > allow / 持久化）

## 各包文档

每个业务包目录下有独立的 `Agent.md`；`libs/` 下的通用库以 `openspec/systems/` 的方案文档为主。

- [`@code-agent/contracts`](./packages/contracts/Agent.md)
- [`@code-agent/rpc`](./libs/rpc/) — 方案见 [systems/rpc.md](./libs/rpc/openspec/systems/rpc.md)
- [`fetch-sse-client`](./libs/fetch-sse-client/README.md) — 方案见 [systems/fetch-sse-client.md](./libs/fetch-sse-client/openspec/systems/fetch-sse-client.md)
- [`@code-agent/agent-core`](./packages/agent-core/Agent.md) ⭐ 核心学习包
- [`@code-agent/electron-main`](./packages/electron-main/Agent.md)（含 preload 入口）
- [`@code-agent/web`](./packages/web/Agent.md)

## 开发约定

1. **Agent 核心优先**：agent-core 是学习重点，保持纯 TS，不依赖 UI 或 Electron
2. **类型先行**：跨包通信的类型定义在 contracts 中，确保前后端类型一致
3. **安全第一**：preload 层只暴露必要的 API，不直接暴露 Node.js 能力
4. **渐进式开发**：每个阶段有明确的可运行产出，不追求一步到位
5. **禁止中间层 re-export**：除了包入口文件（`index.ts`）做统一对外导出外，包内部模块之间**不做 re-export**，该从哪里引用就从哪里直接引用，避免不必要的间接层
6. **积极创建单元测试用例**：不止要开发功能，还要构建起完善的代码质量防护体系
   - 业务包（`packages/`）统一使用 **Vitest**，测试放在被测文件同目录的 `__tests__/` 子目录（`*.test.ts`）
   - `libs/` 下的机制包（`@code-agent/rpc`、`fetch-sse-client`）同样使用 Vitest，测试同样放在 `__tests__/`
   - 用例严格按**功能设计**（需求/规格）编写，不对着已有代码反推——防止测试随代码同错、形同虚设的假通过
   - 断言必须验证真实行为，杜绝"调用不报错就算过"的假断言
   - 场景覆盖要完善：正常路径、边界条件、异常路径缺一不可
7. **积极编写注释**：注释不嫌多，切忌只写代码、不写注释。注释颗粒度要细致——不仅要写清"做什么"（功能说明），关键的设计点和改动处还必须写清"为什么"（设计思路与改动原因），让后续阅读者能快速理解代码背后的意图与来龙去脉
8. **基础库不绑 UI 框架**：`libs/` 下的包（如 `@code-agent/rpc`）不得引入 React / Vue 等 UI 依赖，保证可被任意宿主复用
9. **安全优先**：每项改动先做安全风险评估，遵守[安全编码规范](./docs/engineering/security-guidelines.md)的红线与提交前检查清单；安全与功能冲突时安全优先
10. **需求完成同步测试剧本**：每完成一项新需求，都要评估是否需要同步开发态测试集剧本（`packages/electron-main/dev/mock-script.json`）与 Web 演示按钮。涉及 Agent 事件、工具、确认/提问、错误分类或中断语义的改动，应让新能力能在本地一键复现；判断不需要同步时，在交付说明中写明理由

## 文档管理规范

每个包通过 `openspec/` 管理设计文档，按生命周期分两类：

| 目录 | 定位 | 生命周期 |
| --- | --- | --- |
| `openspec/changes/` | 单次需求的规格、设计、任务、验收文档 | 随需求立项创建，需求完成后作为历史记录归档，不随代码持续更新 |
| `openspec/systems/` | 核心子系统的方案设计文档——把子系统当作"产品特性"来设计：目标、能力边界、关键决策，而非代码实现细节 | 长期维护，随设计演进持续更新，始终反映最新方案 |

维护要求：

1. **核心子系统持续记录**：`systems/` 下只收核心子系统（不求大而全），每个子系统一个文档；内容面向方案设计——讲清"解决什么问题、怎么设计、为什么这样设计"，不贴代码细节；设计定稿或方案演进时及时更新，保证文档反映最新设计
2. **单次需求不追更**：`changes/` 下的文档服务于单次开发，完成后不随后续代码演进更新，避免与 `systems/` 职责混淆
3. **changes 目录命名规范**：目录格式为 `NNN-需求内容`（如 `001-file-tools`），序号按各自 `changes/` 目录内的创建顺序递增（001、002、003…），内部文件按逻辑顺序排列。序号用于直观体现需求的开发顺序，方便回溯
4. **systems 索引**：每个包的 `systems/README.md` 是该包系统文档的索引，新增子系统文档时同步更新索引
5. **变更记录**：偏离既定方案时，按 [变更管理机制](./docs/planning/change-management.md) 在 `changes/NNN-*/change.md` 记录；它是临时的过程记录，变更并入 `systems/` 后删除，`changes/` 仍作为单次需求的历史归档

## 版本管理原则

1. **Commit message 用中文**：提交说明必须使用中文描述，功能说明要简洁精炼、不写长篇大论，不超过 50 字（英文单词计 1 字，固定术语组合计 1 字，如 `git pull`）
2. **分批提交**：一次提交只承载一类变更，按功能、UI、文档、配置等类别拆分提交，不把无关改动混在一起
3. **禁止强推**：不对已推送的提交执行 `git push --force`，历史修订用新提交解决，保证远程历史可追溯
4. **敏感信息不入库**：`.env`、密钥、token 等一律不提交，只通过 `.gitignore` 之外的方式（本地环境、模板文件）管理
