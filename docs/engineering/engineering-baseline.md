# 工程基线（Engineering Baseline）

> 功能蓝图 [agent-v1-blueprint.md](../blueprint/agent-v1-blueprint.md) 回答“做什么”，本文档回答“代码到什么程度算合格”。
> 每期验收同时检查功能完成度与本文档的硬约束；两者冲突时，先保结构，再加功能。

## 1. 分层与依赖治理

### 1.1 全局原则

三条原则适用于所有包，差别只在 DDD 的正式程度：

1. **依赖只向内**：外层可依赖内层，内层不可反向依赖。
2. **边界只通过端口**：跨层调用经由注入的接口，不直接 new 实现。
3. **适配层薄、领域层厚**：适配层只做映射，业务判断留在领域层。

### 1.2 agent-core

**形态**：六边形架构（端口—适配器）+ 按限界上下文分包；**物理上仍是单包**。

不按 `domain / application / infrastructure` 三层摆目录，因为基础设施实现以端口注入为主，三层中会有一层长期为空，模板只会增加噪音。

```text
src/
├─ session/         # Session 聚合、Run、状态机、端口
├─ agent/           # ReAct 执行器
├─ context/         # 消息、上下文压缩
├─ tools/           # 工具协议 + 内置工具
├─ llm/             # Provider 抽象 + OpenAI 兼容实现
├─ observability/   # 生命周期锚点（待建）
├─ verification/    # 验证（待建）
└─ shared/          # 值对象、错误、ID、日志
```

约束：

- **零宿主依赖**：内核层（agent / session / context / llm）不得 import `electron`、`react`、`node:fs`、`node:child_process`；文件系统与子进程只能出现在 `tools/`（唯一 IO 边界），并以端口注入。
- 模块之间只通过各自 `index.ts` 交互，不 deep import。
- 一个目录对应一个可独立理解的领域概念，不按技术层切分。
- 时间、随机、IO、子进程全部经端口注入，禁止在业务代码中直接调用。

### 1.3 electron-main

**形态**：分层架构，不是 DDD。

职责绝大部分是基础设施与适配，没有复杂业务规则；但文件能力、权限、快照有真实逻辑，需要被认真组织。

```text
src/
├─ bootstrap/      # 启动编排
├─ window/         # 窗口与生命周期
├─ rpc/services/   # RPC 适配层（薄）
├─ domain/         # 宿主能力：workspace、snapshot、permission
└─ infra/          # 文件系统、配置存储、子进程
```

约束：

- `rpc/services/` 只做事件与结果映射，出现业务判断即视为分层错误。
- `registerServices` 是**唯一 Composition Root**，其他地方禁止 new 服务或持有单例。
- 不引入装饰器 DI 或 Nest 类框架；服务数量与装配复杂度不足以抵消其抽象成本。

### 1.4 web

**形态**：轻量 DDD，厚逻辑薄 UI。

```text
src/
├─ domain/         # 领域模型与规则（Conversation / Run / Message）
├─ application/    # 用例编排、gateway 端口、事件翻译
├─ infrastructure/ # RPC 客户端与 mock transport
└─ presentation/   # React 组件、hooks、store（薄）
```

约束：

- `domain/` 不得 import React，也不得 import 任何 RPC 实现或事件类型。
- 组件不得直接调用 RPC，必须经 `application` 层。
- `presentation/` 只做渲染与交互编排，业务判定回落到 `domain/`。

### 1.5 依赖方向强制

解耦不能只靠约定，必须有机器检查：

- 包级：`agent-core` 的 `package.json` 不得出现 `electron`、`react`、`@code-agent/contracts` 等外部依赖。
- 模块级：lint 规则禁止跨模块 deep import（`@code-agent/agent-core/src/session/...` 形式）。
- 层内：`web/domain` 禁止 import `infrastructure`；`electron-main/rpc` 禁止 import `domain` 的内部实现。

具体实现方式（ESLint `no-restricted-imports` / dependency-cruiser / 脚本检查）在落地时选定，但**每期验收必须跑这条检查**。

### 1.6 公共 API 收口

- 每个包只通过根 `index.ts` 暴露能力，子路径导入一律禁止。
- 内部类型不对外导出；对外类型集中在 `contracts`（线上格式）或包根导出（领域 API）。
- 删除导出等同于破坏性变更，需在同一期内修正所有调用方。

### 1.7 agent-core 与 contracts 的边界

**agent-core 不依赖 contracts。反向允许**：contracts 以 `import type` 引用内核概念，充当面向终端的类型门面。依赖链因此单向无环：

```text
agent-core（叶子，零依赖）
   ↑ import type
contracts（线上格式 + 应用级 DTO）
   ↑
electron-main / web
```

G07 已完成：`agent-core` 的 25 个文件原先从 contracts 导入（全部 `import type`，运行时零耦合），
现改为内核自持类型、contracts 类型 re-export，依赖方向回到上图。

归属划分：

| 概念 | 归属 |
|------|------|
| `ChatMessage` / `ChatRole` | agent-core |
| `ToolCall` / `ToolDefinition` / `ToolResult` / `ToolContext` | agent-core |
| `AgentEvent` / `SendResult` | agent-core |
| `SessionId` / `RunId` / `SessionStatus` / `SessionScope` / `RunOutcome` | agent-core |
| `Logger` / `LogLevel` / `UserInputCallback`（端口） | agent-core |
| `AppConfig` / `TestConnResult` / `FileNode` / `SessionInfo` / RPC 契约 | contracts |

**同一概念只有一处定义。** contracts 对终端 re-export 内核类型，不复制：

```ts
// contracts/src/agent-events/index.ts
export type { ChatMessage, AgentEvent, SendResult } from '@code-agent/agent-core';
```

仅当线上格式需要窄化时使用派生，仍是编译期运算而非第二次声明：

```ts
export type WireChatMessage = Omit<ChatMessage, 'internalFlag'>;
```

**不引入镜像类型，也不引入结构相等断言。** 断言只为"两份独立定义"存在；一份定义时它没有对象。

只有当某天内核出现不能上线的字段，或线上格式需要跨版本兼容时，才引入显式映射（`toWire()` + 镜像类型）。在此之前，内核改字段直接反映到终端是期望行为——编译器会指出所有需要跟进的位置。

连带改动：`contracts` 增加 `agent-core` 依赖；根构建顺序调整为 `rpc → sse → agent-core → contracts`；project reference 方向反转。

## 2. 类型与运行时边界

核心判断：**类型只在编译期成立，运行时边界必须另有事实来源**。凡是数据跨过不可信边界，就校验一次，且只校验一次。

### 2.1 tsconfig 严格度基线

在 `strict` 之上立即追加：

| 选项 | 作用 | 备注 |
|------|------|------|
| `noUncheckedIndexedAccess` | 索引访问结果带 `undefined` | 收益最大，也最需要一次集中整改 |
| `noImplicitOverride` | 覆写必须显式 `override` | 零代价 |
| `noFallthroughCasesInSwitch` | 禁止 switch 穿透 | 零代价 |
| `noUnusedLocals` / `noUnusedParameters` | 未使用变量即报错 | 零代价，交给 lint 之外的编译器兜底 |

暂不开启 `exactOptionalPropertyTypes`。它会强制区分"字段缺失"与"字段为 undefined"，在可结构化克隆的 DTO 上会催生大量 `?? undefined` 噪音。待 2.6 的可选字段语义约定在全仓落地后再评估。

整改顺序：**先做 2.1（机械改动），再做 2.2–2.4（结构改动）**。反过来会让结构改动混在类型报错里，无法分辨。

### 2.2 校验方案：统一 TypeBox

**不引入 zod / valibot / arktype。** 理由：

- TypeBox 已在 [base.ts](../../packages/agent-core/src/tools/base.ts) 形成正确范式（schema 是唯一事实来源，`Static<S>` 推导参数类型，`execute` 统一校验后分发）；
- 同一形状存在两套 schema 声明，长期必然漂移，而漂移的后果是"校验通过但类型不符"或反之；
- TypeBox schema 本身就是 JSON Schema，可直接作为 LLM 工具定义下发，天然复用。

### 2.3 校验只发生在边界

三处边界，其余位置一律不校验：

| 边界 | 位置 | 校验对象 |
|------|------|----------|
| renderer → main | `libs/rpc` 的 dispatch（校验器由宿主注入） | RPC 方法入参 |
| 磁盘 → 内存 | electron-main 读取 `config.json` / 会话文件后 | 文件内容 |
| LLM → 内核 | Provider 解析流式响应后 | 消息结构、工具调用结构 |

明确不校验的地方：

- **main → agent-core**：同进程、同作者、类型完整，重复校验只会淹没真实错误。
- **agent-core 内部**：内部函数之间靠类型约定，不在每层加守卫。
- **main → renderer**：Electron 结构化克隆保证形状，渲染侧信任协议契约。

工具入参是唯一例外，因为它是"模型产出"，属于不可信输入，已有 `BaseTool.execute` 承担。

`libs/rpc` 是通用库，不得依赖 `contracts`。校验器以参数形式注入：

```ts
// electron-main/bootstrap 中注入，rpc 本身不认识具体 schema
router.registerAll(services, { validators: methodValidators });
```

### 2.4 schema 与类型同源

**谁拥有概念，谁拥有 schema；类型一律由 `Static` 推导。**

- 内核概念（`ChatMessage` / `AgentEvent` / `SendResult` / 工具协议）的 schema 在 agent-core；
- 应用级 DTO（`AppConfig` / `TestConnResult`）的 schema 在 contracts；
- contracts 以 `import type` 引用内核类型并对终端 re-export（见 1.7），不复制定义。

**只给入参写 schema。** 2.3 已定 main → renderer 不校验，因此事件流、查询结果等出站数据不写 schema——为不会执行的检查付体积与维护成本没有意义。

```ts
// agent-core/src/context/message.ts —— 概念与 schema 同址
export const ChatMessageSchema = Type.Object({ /* ... */ });
export type ChatMessage = Static<typeof ChatMessageSchema>;
```

方法签名含 `Promise<void>`、`RpcStream<...>` 等非数据形态，无法整体 `Static` 推导。这类契约采用**类型层 + 参数值层双层，编译器强制对齐**：

```ts
// 类型层：可读，服务实现照旧 implements
export interface ChatService extends ServiceDef<'chat'> {
  send(message: string): RpcStream<AgentEvent, SendResult>;
  confirmTool(toolCallId: string, ok: boolean): Promise<void>;
}

// 值层：只描述需要运行时校验的部分
export const chatSchemas = {
  send: { params: Type.Object({ message: Type.String({ minLength: 1 }) }) },
  confirmTool: {
    params: Type.Object({ toolCallId: Type.String(), ok: Type.Boolean() }),
  },
} satisfies MethodSchemas<ChatService>;
```

`MethodSchemas<T>` 满足两条约束，漂移即编译失败：

1. 键必须覆盖 `T` 的每个方法（`void` / 无参方法可省略 `params`）；
2. 每个 `params` 的 `Static` 必须可赋值给该方法的首个参数类型。

这样保留了契约的可读性与 `implements` 检查，同时让"类型"和"校验"不可能各自演化。**新增 RPC 方法时，不写 schema 就无法通过编译**，这是本节的硬约束。

### 2.5 `any` 禁区

- 导出签名中禁止出现 `any`。未校验的数据一律用 `unknown` 承载，校验后再收窄。
- 现存第一个清理目标：[base.ts](../../packages/agent-core/src/tools/base.ts) 的 `Tool.parameters: Record<string, any>` 与 `execute(params: Record<string, any>)`，应收为 `TSchema` 与 `unknown`。
- `as` 断言只允许出现在适配层（边界映射），且必须附注释说明"为什么此处断言成立"。
- `@ts-expect-error` 必须带原因文字，禁止裸用；`@ts-ignore` 一律禁止。

### 2.6 可选字段语义

统一约定，为后续开启 `exactOptionalPropertyTypes` 铺路：

- 字段**可能缺失**（序列化时不存在该键）→ 用 `?`
- 字段**一定存在但值可为空** → 用 `| null`
- 禁止 `?: T | undefined` 这种双重可选，它让三种状态（缺失 / undefined / 有值）无法区分

### 2.7 落地顺序

0. **agent-core 脱依赖**（见 1.7）：类型迁入内核，contracts 改为 `import type` 门面（全仓一次性，纯机械）
1. tsconfig 严格度整改（全仓一次性，纯机械）
2. `Tool` 接口去 `any`（局部，低风险，先验证范式）
3. 入参 schema：内核侧（`ChatMessage` 等）+ contracts 侧（`AppConfig`），均按 2.4 与概念同址
4. `MethodSchemas<T>` 与各服务方法参数 schema，`router.registerAll` 接入校验器
5. 三处边界的校验补齐（RPC 已有 4 的支撑，配置与 LLM 输出独立）

第 3、4 步会改动 `contracts` 的包形态，具体见 2.8。

### 2.8 contracts 包形态变更

`schema-first` 会在 `contracts` 中引入运行时值。需要先纠正一个前提：它**本来就不是纯类型包**，`DEFAULT_CONFIG` 与 `APP_NAME` 已是运行时导出，被 electron-main 与 web 的 mock transport 消费。因此这不是"纯类型包被污染"，而是"新增一个运行时依赖"。

按 1.7 与 2.4，contracts 只持有应用级 DTO 的 schema（当前主要是 `AppConfig`），内核概念的类型通过 `import type` 引用、不带来运行时；因此这里新增的运行时体积很小。

**产物形态不变**：继续 `tsc -p tsconfig.json` 产出 `dist/*.js` + `.d.ts`，与 `src/` 一一对应；保持 `"type": "module"` 与 ESM-only，不出 CJS。

依据是三个消费方无一走 `require`：

| 消费方 | 解析方式 | 结果 |
|--------|----------|------|
| agent-core | `tsc` + `NodeNext` | 直接消费 ESM |
| electron-main | electron-vite / rollup 打包 | ESM 内联进 main bundle |
| web | Vite | 直接消费 ESM |

**package.json 变更**

| 项 | 变更 | 理由 |
|----|------|------|
| `dependencies` | 新增 `typebox: ^1.4.3` | 与 agent-core 同版本区间；schema 构造需要其运行时 |
| `sideEffects` | 新增 `false` | 必需项，见下 |
| `dependencies` | `@code-agent/rpc` **保留** | `contract.d.ts` 里存在 `import type { RpcStream }`，且 agent-core 自身不依赖 rpc，移走会让下游类型解析断链 |
| `exports` / `main` / `types` | 不变 | 现有 `types` + `import` 已覆盖 Node ESM 与 bundler |
| `tsBuildInfoFile` | 移入 `dist/` | 当前 `tsconfig.tsbuildinfo` 生成在包根，属噪音 |

**`sideEffects: false` 是护栏，不是补救**

[bridge/index.ts](../../packages/web/src/infrastructure/bridge/index.ts) 无条件 `import { createMockTransport } from './mock'`，而 mock 从 contracts 根取 `DEFAULT_CONFIG`；`IS_MOCK` 是运行时判断，rollup 无法静态剔除 mock 模块。由于 `DEFAULT_CONFIG` 与 `AppConfigSchema` 同处 `app-config/config.ts`，该模块必然被求值，**typebox 运行时与 `AppConfig` schema 会进入 renderer 产物**。这是保留 `DEFAULT_CONFIG` 于 contracts 的固定代价，体积小且不再增长。

`sideEffects: false` 的作用是防止未来把其它未被消费的 contracts 模块拖进 renderer，而非消除上述这一处。

若不接受 renderer 携带 typebox，唯一干净的办法是把 `DEFAULT_CONFIG` / `APP_NAME` 移出 contracts（见 2.8 开头提到的前提），届时 web 只做 `import type`，整个 contracts 运行时被完全裁剪。

**版本唯一性**：TypeBox v1 的 schema 是纯 JSON 普通对象（无 `Kind` symbol，原型为 `Object.prototype`），跨副本在运行时安全；副本只影响编译期 `Static<>` 推断。因此用 `pnpm.overrides` 或 catalog 锁同版本即可，不强制。

**tsconfig 不改**，但要接受两个副作用：

- `dist/**/*.d.ts` 出现 `export declare const XxxSchema: TObject<{...}>`，消费方推断 `Static<>` 时需能解析 `typebox` 类型；这依赖 contracts 自身的依赖链接，也是上面"保留 `dependencies`"的另一个理由。
- d.ts 体积增大、`tsc` 变慢。迁移后需实测构建耗时，避免悄悄劣化。

**验证**：`pnpm build:contracts` 后用 `node -e "import('@code-agent/contracts')"` 验证 ESM 可加载且 schema 可 `Compile`；再跑 electron-main 与 web 构建，确认 renderer 内只出现 `AppConfig` 相关 schema，无内核概念 schema 混入。

## 3. 目录与模块规模

约定从现有代码提炼，不做无基础的重新发明——现状大体是好的，只有两处需要统一。

### 3.1 命名

| 对象 | 约定 | 示例 |
|------|------|------|
| 目录 | 小写、单数、语义名词 | `session/` `tools/` `context/` `llm/` |
| 导出 class 的文件 | PascalCase，文件名 = 类名 | `Session.ts` `ToolManager.ts` |
| 导出函数 / 常量 / 类型集合的文件 | camelCase | `ids.ts` `types.ts` `gitignore.ts` |
| 测试 | 与被测文件同名 + `.test.ts` | `PathGuard.test.ts` |
| 类型 | PascalCase；不使用 `I` 前缀 | `SessionPorts` 而非 `ISessionPorts` |

一个文件只承载一个主要导出。出现"顺手再放一个类"时，拆文件。

### 3.2 测试文件位置统一

现状：五个包（agent-core / electron-main / web / rpc / fetch-sse-client）统一采用「与源码同目录的 `__tests__/` 子目录」：`src/foo/Bar.ts` 的测试放在 `src/foo/__tests__/Bar.test.ts`。

决策依据：**colocate 到 `__tests__/`**。

- 跟着文件走：重命名或移动被测文件时，`__tests__/` 目录一起移动，不会漏；
- 视觉分离：源码目录只放实现，测试集中在 `__tests__/`，避免同目录混排；
- 按切面拆多个测试文件时集中在同一 `__tests__/`，统一命名为 `被测类.切面.test.ts`（如 `Session.run.test.ts`、`Agent.hooks.test.ts`）。

连带调整：`tsc` 构建的包必须在 `tsconfig` 中 `exclude: ["src/**/*.test.ts", "src/**/*.testkit.ts"]`，并另建 `tsconfig.test.json`（`rootDir: "."`、`noEmit`、`composite: false`）把测试纳入类型检查，否则测试会被编译进 `dist`；Vitest 的 `include` 仍写 `src/**/*.test.ts`，无需为 `__tests__` 单独配置。

### 3.3 模块规模

现状：`src` 合计约 13k 行，最大文件 589 行。

| 阈值 | 处理 |
|------|------|
| ≤ 300 行 | 正常 |
| 300–500 行 | 允许，但需能一句话说清职责 |
| > 500 行 | 必须拆分 |

判据不是行数本身，而是**能否用一句话描述职责且不出现"并且"**。行数只是触发复查的信号。

当前超标项：[Agent.ts](../../packages/agent-core/src/agent/Agent.ts)（589 行），同时承担 ReAct 循环、工具编排、事件发送、压缩触发四件事，应拆分。`Session.ts`（416）与 `Router.ts`（404）在阈值内，但属重点观察对象。

### 3.4 模块的完整形态

```text
session/
├─ index.ts          # 唯一出口，外部只从这里 import
├─ Session.ts
├─ Session.test.ts
├─ ports.ts
└─ types.ts
```

- 每个模块目录必须有 `index.ts`，这是 1.2「模块之间只经 index.ts 交互」的载体。
- `index.ts` 只做导出，不写实现。
- 测试放在被测文件同目录的 `__tests__/`，不进入 `index.ts`。

### 3.5 禁止的形态

| 形态 | 问题 |
|------|------|
| `utils.ts` / `helpers.ts` / `common.ts` | 名字不表达职责，会无限制膨胀 |
| 一个文件多个不相关导出 | 无法一句话说清职责 |
| 按技术层切分目录（controllers / services / models） | 与 1.2 的限界上下文原则冲突 |
| 深层嵌套（超过 3 层目录） | 通常意味着概念没被正确命名 |

## 4. 错误处理约定

现状是两套混用：`session/errors.ts` 里三个错误类靠 throw，工具层用 `ToolResult.success` 返回失败，`PathGuardError` 既 throw 又被工具捕获转成返回值。三者各有其道理，缺的是一条明确的分界线。

### 4.1 分界线

| 情形 | 形式 |
|------|------|
| 调用方写错了、状态非法、环境已坏 | **throw** |
| 正常业务路径上的一种结果 | **返回值** |

具体到本仓库：

- 非法状态转移（`SessionBusyError`）、会话不存在（`SessionNotFoundError`）→ throw。调用方不该"处理"，该修正调用。
- 工具执行失败（文件不存在、命令非零退出）、LLM 返回格式错误、用户拒绝确认 → 返回值。这些是每天都会发生的正常情况，用异常表达会让控制流混乱。
- 端口实现内部（fs 的 errno、子进程失败）→ 在端口边界归一化为内核错误类型，不把 `ENOENT` 这类原始 errno 漏进内核。

一句话判据：**如果调用方需要为它写 `try/catch` 才算写全，那它就该是返回值。**

### 4.2 三层错误模型

错误和 DTO 一样，是会跨进程流动的东西，因此它必须有统一的定义与格式，而不是各处自由发挥。

| 层 | 形态 | 归属 | 约束 |
|----|------|------|------|
| 内核 | `XxxError extends Error { readonly code }` | `agent-core` | 不序列化，可携带 `cause` 与结构化字段 |
| 线上 | `WireError { code, message, retryable, details? }` | `contracts` | 无 `stack`、无绝对路径、无凭据 |
| UI | 由 `code` 派生的行为 | `web` domain | 不解析 `message`，不自行判断可重试性 |

三层各有其职责，不做互相替代。内核的 `Error` 不进 RPC，线上的 `WireError` 不进内核。

### 4.3 code 的唯一事实源

依赖链是 `agent-core ← contracts ← 终端`（见 1.7），错误码因此可以自然地分层归属：

```ts
// contracts/src/errors
import type { KernelErrorCode } from '@code-agent/agent-core';

export type ErrorCode = KernelErrorCode | TransportErrorCode | TerminalErrorCode;
```

- **内核错误码**定义在 `agent-core/src/errors/codes.ts`，与错误类同处一模块。
- **传输与终端错误码**（`rpc_*`、`config_*`、`workspace_*`、`internal_error`）定义在 contracts。它们是纯线上概念，内核不需要知道。
- `electron-main` 只能使用 `ErrorCode` 中已声明的值，由类型系统强制，不靠自觉。

这样既没有反向依赖，也没有第二份事实源。

命名规则：`<域>_<情形>`，小写下划线，域取自模块名。

| 域 | 示例 |
|----|------|
| `session_` | `session_busy` `session_closed` `session_not_found` |
| `tool_` | `tool_not_found` `tool_invalid_params` `tool_rejected` |
| `llm_` | `llm_rate_limit` `llm_context_overflow` `llm_invalid_output` |
| `context_` | `context_compact_failed` |
| `rpc_` / `config_` / `workspace_` | `config_invalid` `workspace_not_found` |

演进规则：**code 一经使用只增不改**。改名或删除等同破坏协议，需按破坏性变更处理。

### 4.4 `WireError` 定义

```ts
export interface WireError {
  readonly code: ErrorCode;
  readonly message: string;
  /** 由内核给出，UI 不自行推断 */
  readonly retryable: boolean;
  /** 仅允许可安全外传的标量 */
  readonly details?: Record<string, string | number | boolean>;
}
```

- `retryable` 对齐蓝图 4.6 的错误分类，由产生错误的一方决定。
- `details` 放结构化上下文（文件名、退出码、模型名），不含完整路径、凭据、堆栈。
- 该类型同时作为 RPC 出参的失败分支，schema-first 时一并建 schema（见 2.4）。

### 4.5 上下文与文案分离

错误对象承担可诊断性，`message` 承担用户可见性，两者不做同一件事：

- 结构化的上下文（文件路径、命令、退出码、模型名）放在错误对象字段上，供日志与测试断言使用；
- `message` 只写人能读懂的一句话，供 UI 与模型消费。

不把上下文拼进 `message` 再靠正则拆出来。

### 4.6 消息规范

`message` 面向人与模型，包含三要素：**做了什么、为什么失败、能怎么办**。

```text
// 好
读取文件 "src/a.ts" 失败：文件不存在。请先确认路径，或使用 list_dir 查看目录内容。

// 差
ENOENT: no such file or directory, open '/Users/tiny/...'
```

禁止出现在 `message` 中：堆栈、绝对路径里的用户名、凭据、原始 errno 码。这些放字段或日志。

语言统一中文，与仓库现有提示一致。

### 4.7 不吞错

`catch` 之后必须做三件事之一：

1. 转换后重新抛出
2. 转成返回值并记录
3. 显式忽略，并注释说明为何安全

**空 `catch` 一律不允许**，除非带注释说明忽略的安全依据。[PathGuard.ts](../../packages/agent-core/src/tools/support/PathGuard.ts) 的两处空 catch 属于第 3 类（目录不存在时的回退），但只有行内暗示，需补明确注释。

### 4.8 跨进程边界

错误不跨进程原样传递。`electron-main` 捕获后统一归一化为 4.4 定义的 `WireError`：

- `stack`、`cause`、绝对路径只进日志，不进响应；
- 原始 `Error` 对象不得序列化给 renderer；
- 未识别的异常统一归为 `internal_error`，并记录完整日志，避免细节外泄。

RPC 层只做映射，不做判断——"哪些 code 该提示什么"属于 renderer 的 domain 层。

### 4.9 明确不做

| 项 | 不做理由 |
|----|----------|
| 全仓 `Result<T, E>` 替换 throw | JS 异步惯例仍是 throw，全仓 Result 会与 `Promise.reject`、框架异常混用，得不偿失 |
| 错误监控上报 | 无远端，本地日志已够（见第 6 章） |

## 5. 测试策略与夹具

区分两件事：**策略是恒定规则，用例集随分期增量**。否则每期口径不同，后期无法收敛。

### 5.1 四层的职责边界

| 层 | 验证对象 | 依赖 | 速度 |
|----|----------|------|------|
| L1 单测 | 单个模块或类的行为与不变量 | 全假，零 IO | 毫秒级 |
| L2 剧本 | 跨模块协作：Session → Agent → Tool 全链路 | mock LLM（剧本驱动） | 百毫秒级 |
| L2.5 录制回放 | 真实 LLM 响应的解析与异常处理 | 录制的响应样本，离线重放 | 秒级 |
| L3 任务评测 | 端到端任务是否真的完成 | 真实模型 + 真实工作区 | 分钟级 |

判断标准：**能用 L1 覆盖的，不写到 L2；能用 L2 覆盖的，不写到 L3**。越往上越贵、越不稳定，且失败原因越难定位。

### 5.2 建设时机

| 层 | 时机 | 理由 |
|----|------|------|
| L1 | **全程，无例外** | 每个新增或修改的模块必须带测试，属于纪律，不按阶段裁量 |
| L2 | 随会话内核与引擎共同推进，每期增补对应剧本 | 依赖稳定的事件协议 |
| L2.5 | 引擎错误分类与流式解析稳定之后 | 过早建立会被大量假响应拖累，协议一改全部作废 |
| L3 | 工具集与提示词基本收敛之后 | 成本高、噪声大，依赖真实模型 |

最终形成完整四层，但不是"最后一期补齐"——每期结束时，**该期覆盖的部分必须是完整的**。

### 5.3 测试写在接缝上

已发生与计划中的重构（`Turn` → `Run`、agent-core 脱依赖、schema 化）会让绑在内部类型上的测试大面积返工。因此：

- 测公开 API 的**行为**，不测内部类型的**形状**
- 测**端口契约**（给定输入，产出什么事件 / 结果），不测实现调用顺序
- 快照只用于确有必要的稳定结构，且不把类型名写进快照

形状会变，行为不会。

### 5.4 testkit 必须在第 0 期建立

唯一不能分期的东西。否则每期各造一套 fake，后期统一要返工全部用例。

最小内容：

| 能力 | 说明 |
|------|------|
| 剧本 LLM | 按预设脚本产出流式响应，可注入错误与中断 |
| fake clock / ids | 让时间与 ID 可预期，配合端口注入 |
| 内存 store | `SessionStore` 的内存实现，支持故障注入 |
| 事件断言助手 | 按序匹配事件、忽略无关字段、断言终局结果 |

放在独立目录，不归属任何包的 `src`，避免被视为生产代码。

### 5.5 fake / mock / 真实 的选型

| 对象 | 选择 | 理由 |
|------|------|------|
| 端口（Logger / clock / ids / store / confirm） | fake | 行为确定、可断言 |
| LLM Provider | 剧本 fake（L1/L2）；录制回放（L2.5）；真实（L3） | 按层选型，同一概念允许三种实现 |
| 文件系统 | L1 用内存实现；L2 起用临时真实目录 | 路径与 IO 语义用假的重写一遍得不偿失 |
| 子进程 | L1 fake；L2 起真实执行 | 同上，且需要真实退出码与信号行为 |
| 网络 | 一律 fake，禁止真实出网 | 测试不得依赖外部可用性 |

原则：**边界以内用 fake，边界以外用真实**。这与发展原则（内层纯、外层薄）同构。

### 5.6 覆盖率

只作信号，不作目标。用来发现"某块明显是空的"，不设百分比门槛。门槛会诱导写无断言的空测试。

### 5.7 每期验收口径

1. 本期新增或修改的行为都有对应层级的测试
2. 全量测试通过
3. 没有遗留的 `.skip` / `.only`

不使用"总覆盖率"作为验收项。

### 5.8 运行器统一到 Vitest

全部 `packages/*` 与 `libs/*` 统一使用 Vitest。G04 已完成：`libs/rpc` 的 12 个用例文件已从 `node:test` + `tsx` 迁出。

理由：testkit 要被所有包消费。两套运行器意味着两套断言风格、两套定时器控制、两套 mock 能力，共用断言助手就无从谈起。

配置形态：

- 根目录一份基础配置（`environment: 'node'`、不启用 `globals`，断言显式 import），各包只覆盖差异项；
- 差异项仅限运行环境（如 web 需要 DOM 环境）；
- `libs/rpc` 迁移时已同步删除 `tsx` 依赖，`test` 脚本改为 `vitest run`。

### 5.9 `check.md` 的口径

`openspec/changes/*/check.md` 是**验收项草案**，不是验收结论。它是设计期列出的"应该验什么"，实现完成后极少逐条回填。

因此统一约定：

- 文件开头必须注明「本清单未与实际实现同步维护，勾选状态不可作为验收依据」；
- 真实验收结论写在文末「验收记录」（或对应 `tasks.md` 的完成状态）；
- 不为了"账目好看"批量补勾——那会把不可信的清单伪装成可信的。

## 6. 质量工具与检查入口

定位：单人开发。多人协作型基础设施一律不建，只保留**能自动发现自我漂移**的检查。

真实风险不是"别人不守规矩"，而是"自己忘了"。因此目标不是加钩子，而是把检查收成一条命令。

### 6.1 明确不做

| 项 | 不做理由 | 重新评估的触发条件 |
|----|----------|--------------------|
| CI（GitHub Actions 等） | 无远端协作，本地命令即是 CI | 出现第二个开发者 |
| pre-commit hook（husky） | 单人也会烦，且可被 `--no-verify` 绕过 | 出现第二个开发者 |
| commitlint / 强制 conventional | 不必加一道拦自己的关卡 | 需要自动生成 changelog 时 |
| ESLint | `strict` + `noUnusedLocals` / `noUnusedParameters` 已覆盖大部分；剩余价值主要是 `no-floating-promises`，其代价是 type-aware linting 的配置与耗时 | 出现反复的漏 `await` 类 bug |
| Prettier | 编辑器格式化足够，仓库内再放一份只会产生格式化 diff 噪音 | 出现多人同时改同一文件 |
| 覆盖率门槛 | 第 5 章已定：覆盖率是信号不是目标 | 不设 |

### 6.2 保留的检查

| 检查 | 命令 | 覆盖 |
|------|------|------|
| 类型 | `pnpm typecheck` | 全仓编译期正确性 |
| 测试 | `pnpm -r test` | 各包 Vitest |
| 依赖边界 | `node scripts/check-boundaries.mjs` | 第 1 章架构约束 |

`pnpm check` 依次执行三者，任一失败即中断。这是提交前唯一需要记住的命令。

### 6.3 依赖边界检查

自建脚本，不引入 dependency-cruiser。做法：扫各包 `package.json` 与源码 import 说明符，违规时打印"文件:行 + 规则"，非零退出。

规则清单：

| # | 规则 |
|---|------|
| 1 | `agent-core` 的 `dependencies` 不得出现 `electron` / `react` / `@code-agent/contracts` |
| 2 | `agent-core` 内核层（agent / session / context / llm）不得 import `electron` / `react` / `node:fs` / `node:child_process` / `@code-agent/contracts`；`src/tools/**` 为唯一 IO 例外，`src/llm/MockProvider.ts` 允许 `node:fs`（开发用剧本加载） |
| 3 | `web/src/domain` 不得 import React、`infrastructure`、`@code-agent/rpc/*` 实现 |
| 4 | `electron-main/src/rpc/services` 不得 import `domain` 内部实现 |
| 5 | 全局禁止 deep import（`@code-agent/*/src/...`） |
| 6 | `web/src/domain` 与 `web/src/application` 对 `@code-agent/contracts` 只允许 `import type` |

第 6 条把 `DEFAULT_CONFIG` 这类运行时值的使用范围限定在 `infrastructure`。

脚本本身属于工程工具，放在根目录 `scripts/check-boundaries.mjs`，不计入任何包的产物。G10 已落地：`pnpm check` 依次跑类型、全仓测试与边界脚本，任一失败即非零退出；检查会跳过测试文件、`node_modules`、`dist` 与符号链接。

### 6.4 提交约定

不强制任何格式。唯一约定：**提交前 `pnpm check` 通过**。

## 7. 构建与安装

原则与第 6 章一致：**只为真实需求付出构建成本**。私有包只产出宿主需要的格式，安装包等到真要分发时再做。

### 7.1 产物矩阵

| 包 | 产物 | 模块格式 | 依据 |
|----|------|----------|------|
| `libs/rpc` | `dist/` + `dist/cjs/` | ESM + CJS | 定位是可发布的独立库，需兼容两种消费方 |
| `libs/fetch-sse-client` | `dist/` | ESM | 仅被 agent-core 消费 |
| `packages/agent-core` | `dist/` | ESM | 私有，由宿主打包 |
| `packages/contracts` | `dist/` | ESM | 私有，由宿主打包 |
| `packages/electron-main` | `dist/main` `dist/preload` `dist/renderer` | 由 electron-vite 决定 | 终端产物 |

判断规则：**只有发布出去给别人 `require` 的库才出双格式**，其余一律 ESM。为私有包加 CJS 只会让构建变慢、产物翻倍，没有消费方。

`web` 不单独产出——它由 electron-vite 的 renderer 构建直接消费，无独立构建步骤。

### 7.2 声明与 sourcemap

- `declaration: true` + `sourceMap: true`：保持，调试需要。
- `declarationMap: false`：保持关闭。它能让"跳转到定义"落到 `.ts` 源码，但会让 `dist` 里多出一整套 `.d.ts.map`，收益不足以抵消噪音。

### 7.3 构建顺序

G07 完成后（当前状态）：

```text
rpc → fetch-sse-client → agent-core → contracts → electron-main
```

`agent-core` 已不依赖 contracts，反过来 contracts 依赖 agent-core（re-export 内核词汇），
顺序不同步就会从旧的 `dist` 读类型。四个库包的 `dev` 均为 `tsc --watch`，保留。

> 历史：G07 完成前 agent-core 仍 `import type` contracts，顺序为
> `rpc → contracts → fetch-sse-client → agent-core → electron-main`。

### 7.4 开发期必须 watch

现状：根 `dev` 只执行一次 `build:packages`，然后启动 electron-vite。后果是**改了 agent-core 源码但没重新构建，Electron 里跑的是旧产物**，表现为"代码明明改了却没生效"，且没有任何报错。这是当前最容易浪费时间的一个坑。

决策：`pnpm dev` 先按顺序构建一次，再并行运行四个库包的 `tsc --watch` 与 electron-vite dev。

不引入 `concurrently` 等额外依赖，用 pnpm 自身的并行能力：

```json
"dev": "pnpm run build:packages && pnpm -r --parallel --filter @code-agent/rpc --filter fetch-sse-client --filter @code-agent/agent-core --filter @code-agent/contracts --filter @code-agent/electron-main run dev"
```

两个易错点：

- **必须显式 `--filter`**。`pnpm -r --parallel run dev` 会顺带启动 `@code-agent/web` 的独立 vite 与 `libs/rpc/examples/electron-basic` 的 electron-vite，弹出第二个窗口。
- **保留前置的 `build:packages`**。`tsc --watch` 首次编译有延迟，electron-vite 启动过早会读到缺失或过期的 `dist`。

### 7.5 打包与安装

**现阶段不做安装包。** 目标是"能在本机跑起来"，不是"能分发"。

只在 `electron-vite build` 之后用 `electron .` 验证产物可启动。触发条件明确后再做：需要给别人使用，或需要换机器部署。

届时选 **electron-builder**（不用 forge），理由：单文件配置、macOS 目标成熟、后续签名与公证路径清晰。首个目标只做 `--dir`（直接产出 `.app`），不做 dmg 与签名。

### 7.6 版本与发布

- 私有包 `version` 不参与语义，保持 `0.1.0` 不动。
- 不引入 changesets 或统一版本管理——那是发布与协作需求，当前没有。
- `libs/rpc` 虽具备发布条件（有 README、CHANGELOG、LICENSE），但保持 `private: true`，等真有外部消费方再处理。

## 8. 安全工程

### 8.1 威胁模型

先定边界，再谈措施。三类不可信输入：

| 来源 | 为何不可信 |
|------|-----------|
| LLM 输出 | 可被提示注入操控，会主动尝试越界 |
| 被操作的仓库内容 | 文件内容、`AGENTS.md` 都可能携带注入指令 |
| renderer | 渲染的是不可信内容，是攻击面的入口 |

main 与 agent-core 的代码视为可信。**真正的危险面只有两个：文件系统与子进程**。其余安全措施都应围绕缩小这两个面展开。

### 8.2 路径边界

现有 [PathGuard.ts](../../packages/agent-core/src/tools/support/PathGuard.ts) 已经做得比较扎实：`resolve` → 越界判断 → `.git` 拦截 → `realpath` 二次校验（含符号链接与父目录回退）。`resolveAndValidate` 是文件类工具的唯一入口，这条要守住。

两个缺口：

**缺口一：`.agent/` 未受保护。** 蓝图 4.4 定过 `.agent/` 是工具维护、模型不可写的状态目录，但 PathGuard 目前只拦 `.git`。需扩展为"受保护目录清单"，`.agent/` 与 `.git` 同级。

**缺口二：PathGuard 曾直接 import `node:fs`（`realpath`）。** G08 已改：`realpath` 抽成 `RealPathPort` 注入，PathGuard 本身不再触碰 fs，Node 适配器隔离在 `support/realPathPort.ts`；测试可注入假端口验证逃逸判定。

处理方式：把 `realpath` 抽成端口注入，`node:path` 保留（纯计算，不涉 IO）。这样既维持 1.2 的零宿主依赖，又保证"每个文件工具都过守卫"这条不变量留在内核手里。

不要把 PathGuard 下移到 electron-main——那会让内核的工具失去自校验能力，安全性变成依赖宿主自觉。

### 8.3 命令执行边界

现状核查：

| 项 | 现状 |
|----|------|
| 工作目录约束 | ✅ `cwd` 经 PathGuard 校验，默认项目根 |
| 超时兜底 | ✅ 有 `timeout_ms`，默认值 + 终止 |
| 危险命令拦截 | ❌ 未实现（蓝图 4.11 已定黑名单策略） |
| 逐次确认 | ✅ 通过 `requiresConfirmation` |
| 环境变量 | ❌ 未处理，子进程继承完整 `process.env` |
| 进程组终止 | ❌ 只终止 shell 本身，孙进程可能残留 |

后三项是待补项。环境变量按白名单最小化（`PATH` / `HOME` / `LANG` 等），避免把宿主的令牌类变量泄漏给模型发起的命令。进程组终止用 `detached: true` + `process.kill(-pid)`。

`shell: true` 保持——黑名单 + 逐次确认的策略本身就假设命令要交给 shell 解释，改用参数数组会让"用户看到什么就执行什么"这一确认前提失效。

### 8.4 密钥

现状：`apiKey` 明文存放在 `userData/config.json`（[ConfigServiceImpl.ts](../../packages/electron-main/src/rpc/services/ConfigServiceImpl.ts#L53)）。

决策：用 Electron `safeStorage` 加密后存储，写入时判断 `isEncryptionAvailable()`；不可用时退回明文，并在设置页显式提示。macOS 上即 Keychain，成本很低，没有理由不做。

日志侧：

- 统一 redact，过滤 `Authorization`、`apiKey`、`token` 等字段；
- 密钥不得出现在 `AgentEvent`、错误信息、调试日志中；
- LLM 请求日志只记录 `baseUrl` 与模型名，不记录 headers。

### 8.5 渲染进程

现状：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`（[MainWindow.ts](../../packages/electron-main/src/window/MainWindow.ts)）。

前两项是硬底线，不得回退。`sandbox: true` 于第八期开启（2026-12-16）：前置验证通过——preload 由 electron-vite 打成单文件 CJS（`dist/preload/index.js`，仅 `require('electron')`），依赖在 `electron.vite.config.ts` 中通过 `externalizeDeps.exclude` 打入而不是外部化。冒烟：应用启动后窗口 `did-finish-load`，`typeof window.transport === 'object'`（桥已挂载）；开启后冷启动温热中位数 1341.7ms，无退化。

### 8.6 供应链

- `pnpm-workspace.yaml` 已有 `onlyBuiltDependencies` 白名单，这是有效的控制手段，新增 postinstall 依赖必须显式加入并说明理由。
- 锁定 `pnpm-lock.yaml`，不手工改版本。
- 新增依赖的准入标准：能说明清它解决什么、是否可被标准库或现有依赖替代。个人项目不做完整审计，但"顺手加一个包"要有代价。

### 8.7 明确不做

| 项 | 不做理由 | 触发条件 |
|----|----------|----------|
| 容器 / 沙箱隔离执行 | 成本远超当前收益 | 需要执行不可信第三方代码 |
| 网络出口白名单 | 会直接削弱 `web_fetch` 与 `run_command` 的实用性 | 出现真实外泄风险场景 |
| 代码签名与公证 | 不分发安装包 | 需要给别人安装时（见 7.5） |
| 完整依赖审计流程 | 单人项目，投入产出不匹配 | 出现对外分发 |

## 9. 性能基线

只定**我们控制得了**的部分。LLM 的 TTFT、网络抖动、模型输出速度都不入指标——把它们算进来，指标只会变成对环境抱怨。

### 9.1 三条指标

| 指标 | 定义 | 基线 |
|------|------|------|
| 冷启动 | 进程启动 → 窗口可交互（生产构建） | < 2s |
| 事件转发延迟 | 内核 emit 事件 → renderer 完成渲染 | < 50ms |
| 长会话稳定性 | 200 轮后主进程堆内存无单调增长趋势 | 无泄漏 |

三条都可在本机直接量到，不需要引入测试框架。

- **冷启动**：`electron .` 后手工记时，偶发偏差大，只做量级判断。
- **事件转发延迟**：RPC Inspector 已有两侧时间戳（`5f23a27`），直接读差值。
- **长会话稳定性**：脚本灌 200 轮假事件（不经 LLM），观察 `process.memoryUsage().heapUsed` 曲线。判据是"是否持续上升"，不是绝对值。

上下文体积由蓝图的压缩阈值（80%）兜底，属于功能正确性而非性能指标，不在此处重复约束。

### 9.2 使用方式

基线只在**变更前后对比**时有用，不做定期跑分。

- 首次采集后记入对应包的 `openspec/systems/` 文档；
- 后续出现"感觉变慢了"，先对比这三项，再决定是否深挖；
- 劣化超过 30% 才值得投入优化。

没有观测到劣化就不优化。个人项目最容易犯的错不是慢，是提前优化把代码搞复杂。

### 9.3 工具输出截断

两层阈值，管的是两件不同的事：**能不能读**，与**能回传多少**。

| 层 | 阈值 | 判定时机 | 行为 |
|----|------|----------|------|
| 单文件 | 1MB | 读取前（`stat`） | 不读，返回提示改用行范围读取或搜索 |
| 单次回传 | 100KB | 工具出口 | 截断并追加标记 |

约束：

- 截断发生在**工具出口**，每个 `ToolResult` 进入上下文前统一处理。`ContextManager` 只负责 token 预算，不再做字节截断——现在两处都有，需收口到一处。
- 保留侧按工具语义区分：
  - `read_file` / `list_dir` / `search_by_regex` / `web_fetch` → 保留头部
  - `run_command` → 保留尾部（构建与测试的失败信息在末尾）
- 标记格式固定：`[输出已截断：原始 N 字节，已保留 M 字节]`
- 截断只影响回传给模型的内容，不改变工具执行结果与 UI 展示。

### 9.4 明确不做

| 项 | 不做理由 |
|----|----------|
| 基准测试套件（benchmark） | 维护成本高于收益，三项手工指标已覆盖真实感知 |
| 性能回归 CI | 无 CI（见第 6 章） |
| 帧率 / 渲染性能优化 | 聊天 UI 的渲染量不构成瓶颈；虚拟滚动等到消息数真有上千再谈 |
| 大文件读取专项优化 | 先由工具结果截断策略控住内存，不预设做流式读 |

## 附录：硬约束清单

每期验收逐项核对。

- [ ] `agent-core` 无宿主依赖（electron / react / fs / child_process）
- [ ] `agent-core` 不依赖 `@code-agent/contracts`
- [ ] 无跨模块 deep import
- [ ] `web/domain` 不依赖 React 与 RPC 实现
- [ ] `rpc/services` 不含业务判断
- [ ] Composition Root 唯一
- [ ] 外部输入在边界完成校验
- [ ] 新增 RPC 方法有对应 schema（不写则编译失败）
- [ ] 导出签名无 `any`，未校验数据用 `unknown`
- [ ] 业务代码无直接 `Date.now()` / `Math.random()` / 文件 IO
- [ ] 错误使用统一 `ErrorCode`，未自造字符串
- [ ] 跨进程错误响应为 `WireError`，无 `stack` / 绝对路径 / 凭据
- [ ] 新增能力有对应层级的测试
- [ ] `pnpm check` 通过（typecheck + test + 依赖边界）
- [ ] 文档与实现无矛盾
