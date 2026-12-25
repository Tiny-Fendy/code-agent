# @code-agent/web

> React 前端 — 渲染进程 UI

## 职责

- 对话界面（消息展示、输入框、流式输出、工具确认、错误重试）
- 文件树面板与只读文件预览
- 设置页面（API 配置 + 连接测试）
- 会话状态管理（领域聚合 + Zustand 镜像）
- 通过 bridge 层与主进程通信（Electron / 纯浏览器 mock 双环境）

## 目录结构

```
src/
├── main.tsx                 # 入口
├── App.tsx                  # 根组件（三栏布局骨架，只做编排）
├── application/             # 应用层：I/O 编排（不认识 UI，也不被领域依赖）
│   ├── ChatSessionService.ts    # 会话应用服务：持有流句柄、编排时序、调用领域
│   ├── createChatSession.ts     # 单例装配：把 rpc 客户端适配为 ChatGateway 端口
│   └── intake/wireIntake.ts     # 防腐层（ACL）：传输事件 → 领域意图
├── domain/                  # 领域层（纯 TS，零 React / DOM / Electron 依赖）
│   ├── conversation/        # 会话聚合
│   │   ├── Conversation.ts  # 聚合根：轮次集合、不变量、快照、订阅
│   │   ├── Turn.ts          # 轮次：用户输入 + N 条助手消息 + 终局
│   │   ├── Message.ts       # 消息：parts（TextPart / ToolCallPart）与流式状态
│   │   ├── parts/           # 消息分段实体（TextPart / ToolCallPart + 索引）
│   │   ├── outcome.ts       # 领域结果词汇（TurnOutcome / ToolCallState / ConversationStatus）
│   │   ├── snapshot.ts      # 只读快照类型（消息级缓存的对象形状）
│   │   ├── ids.ts           # 轮次 / 消息 id 生成
│   │   └── index.ts
│   ├── config/settings.ts   # 设置表单值 ↔ AppConfig 映射（纯函数）
│   └── file/tree.ts         # FileNode → antd Tree、basename、语言/围栏推导
├── infrastructure/          # 基础设施层：与外部世界对接
│   └── bridge/
│       ├── index.ts         # 环境检测 + 类型化 rpc 客户端（含流式方法清单）
│       ├── mock.ts          # 纯浏览器调试用 mock Transport
│       └── global.d.ts      # window.transport 全局类型声明
└── presentation/            # 表现层：渲染 / 交互 / 状态镜像
    ├── components/
    │   ├── Chat/            # ChatArea / MessageList / MessageItem / ChatInput / Markdown
    │   │   ├── MessageErrorNotice.tsx  # 终局错误提示与重试入口
    │   │   ├── partRenderers.tsx       # parts → 组件映射
    │   │   └── parts/       # TextPartView / ToolCallPartView / ToolConfirmActions
    │   ├── FileTree/        # FileTreePanel / FilePreviewDrawer
    │   ├── History/         # SessionHistoryDrawer（历史列表 / 只读流水 / 新建会话）
    │   ├── Settings/        # SettingsModal（5 字段配置 + 连接测试）
    │   └── TopBar/          # 环境标签 / 项目名 / 模型名 / 历史入口 / 设置入口
    ├── hooks/               # 副作用接线（useChatStream / useAutoScroll / useProjectActions）
    ├── store/               # Zustand 镜像（chatStore / projectStore / settingsStore / sessionHistoryStore）
    └── styles/global.css
```

> RPC 客户端 Proxy 与 RpcStream 句柄的实现位于 `libs/rpc`（`@code-agent/rpc/renderer`），
> bridge 层只做环境选择与适配。

## 分层与数据流

依赖方向单向：`presentation → application → infrastructure`，`presentation` / `application` 都依赖 `domain`，
`domain` 不依赖任何上层。

```
rpc 流（infrastructure）
   └→ ChatSessionService（application，唯一状态变更入口）
        └→ wireIntake（ACL：AgentEvent / SendResult → 领域意图）
             └→ Conversation（domain，同步变更 + 不变量）
                  └→ getSnapshot()（消息级缓存）
                       └→ chatStore（zustand 镜像）
                            └→ 组件选择器订阅（memo 精确到消息粒度）
```

**关键边界**：

- `wireIntake` 是 web 中唯一 import `AgentEvent` / `SendResult` 的地方，负责抹平协议与领域语义差异
- `ChatSessionService` 持有流句柄、管理「至多一条在途流」；`Conversation` 只做同步状态变更，不认识 RPC
- `chatStore` 是纯镜像，不含业务逻辑，状态变更只能经 `ChatSessionService`
- `sessionHistoryStore` 只读取历史列表与流水，抽屉内预览不切换主进程活动会话；「新建会话」才调用 `chat.createSession` 并复位主对话区
- 会话模式与任务清单：`AgentMode` / `TodoSnapshot` 定义在 `domain/conversation/snapshot.ts`（领域自有词汇，不 import contracts），
  由 `wireIntake` 翻译 `todo_updated`、由 `ChatSessionService` 在 `getSession` / `recover` 后同步；
  `setMode` 先落主进程、成功后才改领域状态，界面不抢先显示"已切换"

## Bridge 层设计

为支持**纯 Web 环境独立调试 UI**，桥接层封装类型化 RPC 客户端：

- **Electron 环境**：使用 `window.transport`（preload 暴露的哑管道）
- **纯 Web 环境**：使用 mock Transport（模拟主进程信封协议与流帧推送）
- `IS_MOCK` 供顶栏环境标签等 UI 感知当前模式
- `streamMethods` 用 `satisfies StreamMethodsOf<MainServices>` 对照契约：契约新增流式方法而清单漏登记时编译报错

使用方式：

```typescript
import rpc from '@/infrastructure/bridge';

// 普通方法：Promise + 失败抛 RpcError
const config = await rpc.config.get();

// 流式方法：同步拿到事件句柄
const stream = rpc.chat.send('你好');
stream.on('text_delta', (data) => console.log(data.delta));
// 终局三态收口：completed（含 SendResult）/ failed / aborted
stream.onEnd((end) => { if (end.status === 'failed') console.error(end.error); });
stream.abort(); // 取消 → onEnd 收到 { status: 'aborted' }
```

mock 发送口令（纯浏览器调试用）：

- 默认：回显消息 + 流式文本
- `/fail ...`：业务失败终局（llmFailed），用于验证失败态与重试
- `/tool ...`：工具确认流（tool_call_start → tool_call_confirm 挂起 → confirmTool 决议后继续）
- `/ask ...`：问答流（tool_call_start 携带问题 → answerUserInput 回答后回灌 tool_call_result）
- `/verify-pass ...`：验证通过剧本（执行 run_command，终局带 verification passed + 退出码 0）
- `/verify-fail ...`：验证失败剧本（终局带 verification failed + 退出码 1，Run 仍为 completed）
- `/change ...`：变更剧本（write_file 成功，终局带两份文件的 changeSet；「查看变更」可逐文件回滚，回滚后差异收缩）
- `/conflict ...`：写冲突剧本（read_file 后 write_file 失败，错误正文含「读取时 vs 当前」行级差异，本轮不产生变更集）
- `/danger ...`：破坏性命令剧本（run_command 确认流带 `destructive` 标记，确认卡片显示「此操作无法通过回滚撤销」）

> 注：web 侧 mock Transport 为自实现（`infrastructure/bridge/mock.ts`），因为确认流需要「挂起 → 外部决议 → 恢复」的时序，
> 通用 mock 框架的静态脚本无法表达。

## 技术栈

- **框架**：React 18.3 + TypeScript
- **组件库**：Ant Design 5.20 + @ant-design/icons 5
- **状态管理**：Zustand 4.5（仅作领域快照镜像）
- **Markdown**：react-markdown 10 + remark-gfm + rehype-highlight（highlight.js）
- **构建**：Vite（Electron 环境下由 electron-vite 接管）

## 开发约定

1. **UI 不直接依赖 IPC**：所有与主进程的通信都通过 bridge 层
2. **状态集中管理**：跨组件共享的状态放 Zustand，组件内部状态用 useState
3. **流式渲染**：对话消息支持流式追加，不要等完整回复再渲染
4. **协议与领域分离**：传输协议的字段语义只在 `application/intake` 解释，领域层零感知
5. **文档分层**：`openspec/changes/` 放单次需求文档；`openspec/systems/` 放核心子系统的方案设计文档（bridge 消费层、聊天 UI，当前为索引待记录）——规范见根 Agent.md

## 编码风格

核心原则：**重 TS 层、轻 UI 层** —— 逻辑尽量下沉到 TS 层，组件保持「薄」。

- **薄组件、厚逻辑**：组件只做两件事——渲染 UI、把交互事件转接给逻辑层。业务规则、数据加工、副作用编排一律写在 store / hook / application 里，组件文件中不出现大段过程式逻辑。
- **积极拆分**：组件只承担单一职责，体量膨胀或出现第二职责时立即拆分——界面拆子组件，可复用或复杂的逻辑（流订阅、事件绑定、滚动策略等）抽成自定义 hook。宁多一个文件，不堆一个大组件。
- **轻量级 DDD 分层**：代码按「表现层 / 应用层 / 领域层 / 基础设施层」组织，依赖方向单向。
  - **表现层（presentation/）**：`components/`、`store/`、`hooks/`、静态资源与样式。只负责渲染、交互与状态编排，不含业务规则；带业务语义的状态流转交给应用层与领域层。
  - **应用层（application/）**：I/O 编排与用例——持有流句柄、编排异步时序、把 RPC 结果翻译成领域调用；定义端口（如 `ChatGateway`）由基础设施层实现。
  - **领域层（domain/）**：业务核心——实体、值对象、聚合根与领域服务。纯 TS，不依赖 React / DOM / Electron，可独立单测。如：轮次与消息模型、工具调用状态机、会话阶段派生。
  - **基础设施层（infrastructure/）**：与外部世界的对接——`bridge/`（主进程 RPC 通信、mock transport）、环境检测。实现上层定义的端口。
- **积极注释**：文件头写职责概述；导出的函数、hook、store action 写清意图与边界；优先解释「为什么这么写」，其次才是「做了什么」；复杂状态流转（如 Agent 事件 → UI 状态的映射）必须配注释。

## 运行

### 纯 Web 模式（UI 调试）

```bash
pnpm --filter @code-agent/web dev
```

### Electron 模式（完整应用）

在根目录运行：

```bash
pnpm dev
```

### 测试

Vitest，测试文件放在被测源码同目录的 `__tests__/` 子目录（`*.test.ts`）：

```bash
pnpm --filter @code-agent/web test
```

## 依赖

- `@code-agent/contracts` — 共享类型与服务契约
- `@code-agent/rpc` — RPC 通信机制（renderer 客户端 / mock 框架）
