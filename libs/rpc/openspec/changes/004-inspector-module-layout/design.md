# Inspector 模块结构重组 - 设计方案 (design.md)

> 所属系统：[RPC 通信机制包](../../systems/rpc.md)
> 状态：**已实现（纯结构重构，2026-11-01）**。不改变协议、事件模型、面板行为、产物路径与公共导出面。
> 行为契约仍以 [002-rpc-inspector/spec.md](../002-rpc-inspector/spec.md) 为准。

## 1. 背景

Inspector 功能已完整（002 Task 1–8）：协议层埋点、main 单点聚合、独立窗口面板、判别联合事件模型、
上报校验与渲染侧安全。但实现期以「先跑起来」为目标，`src/inspector/` 下 17 个文件平铺，
三个执行环境（preload 隔离世界、main 进程、面板页面）与不属于任何进程的纯逻辑混在同一层，
归属只靠 `main-` / `preload-` 前缀表达，依赖方向与状态所有权只能靠读代码推断。

本次不改任何行为，只回答两个问题：

1. **子模块怎么划分**：按「纯逻辑 / 采集 / 展示」三层，而非按运行环境零散堆放
2. **子模块怎么配合**：单向依赖规则 + 状态所有权归属，使后续改动有明确落点

## 2. 现状问题

| 编号 | 问题 | 证据 |
| --- | --- | --- |
| P1 | 一个文件承担四种职责 | `main-panel.ts`：privileged scheme 注册、`protocol.handle`、窗口生命周期、订阅广播 + control 通道；持有 `panelWindow` / `protocolRegistered` / `controlRegistered` / `subscribers` 四份模块级状态 |
| P2 | 页面文件三合一 | `panel/html.ts` 440 行 = CSS（约 110 行）+ DOM 模板 + 客户端脚本（约 250 行，状态机 / 渲染拼装 / DOM 接线混在一起） |
| P3 | 采集层没有名字 | `main-inspector` / `preload-inspector` / `trace-emitter` / `main-tracer` 散落，看不出「采集」这一层 |
| P4 | 依赖方向双向 | `main/dispatch-handler.ts` import `inspector/events.ts`，而 `capture` 又 import `main/Router`、`main/dispatch-handler` 的类型；结构上没有单向规则 |
| P5 | 状态所有权隐式 | tracer 单例（`main-tracer`）、订阅表（`main-panel`）、preload 的 WeakMap 共享状态（`preload-inspector`）分散三处，无法一句话回答「谁拥有状态、谁只做转换」 |

## 3. 方案

### 3.1 目标结构

```
src/inspector/
  index.ts            # 公共导出面（位置不变，package exports 不变）
  core/               # electron-free：契约与纯转换，不归属任何进程
    types.ts          # RpcTraceEvent 判别联合
    events.ts         # 事件模型唯一写入点（TraceOrigin + 三个构造器 + streamIdOf）
    sanitize.ts       # 上报事件校验与重建（信任边界）
    truncate.ts       # payload 截断
    tracer.ts         # 环形缓冲 + 订阅
    trace-id.ts       # createTraceId
    stream-map.ts     # streamId → 调用身份（FIFO 500）
    channels.ts       # 三个 inspector 通道常量
  capture/            # 采集层：只负责「来源 + 去向」，状态归这里
    renderer.ts       # preload 侧埋点（原 preload-inspector.ts）
    main.ts           # main 侧聚合入口（原 main-inspector.ts）
    emitter.ts        # 流帧包装（原 trace-emitter.ts）
    main-tracer.ts    # main tracer 单例的唯一持有者
  panel/              # 展示层：只消费事件，不产生事件
    index.ts          # 装配：registerInspectorSchemePrivileges / openInspectorPanel（原 main-panel.ts）
    protocol.ts       # scheme 常量 + privileges + protocol.handle + 面板 preload 定位
    window.ts         # 窗口创建 / 聚焦
    publisher.ts      # 订阅表 + 快照 + 广播 + control 通道
    preload.cts       # 路径不变（产物仍为 dist/inspector/panel/preload.cjs）
    page/
      html.ts         # 外壳装配：head / DOM 骨架 / script 拼接
      style.ts        # PANEL_CSS
      render.ts       # 展示值 → HTML 片段（纯字符串函数）
      app.ts          # 状态机 + DOM 接线（控制器）
      view-model.ts   # 视图纯逻辑（时间 / 状态 / 流向 / 分组 / payload 格式化）
```

### 3.2 依赖规则（单向）

```
core  ←  capture  ←  panel
                     └─ page: view-model ← render ← app ← html
```

- `core` 不得 import `capture` / `panel`，也不得 import electron（含类型层）
- `capture` 可 import `core` 与 `main` 层的**类型**（`StreamEmitter` / `InvokeSenderLike` / `DispatchInspector`），
  不 import `panel`
- `panel` 可 import `capture`（读聚合源 `getMainTracer()`）与 `core`
- `page/render.ts` 不读模块级状态、不访问 DOM（展开态由控制器作为参数传入）
- `page/app.ts` 是唯一的状态与 DOM 读写方

**关于 P4 的双向 import**：`main` 层以 `DispatchInspector` 定义「埋点端口」，inspector 实现它（依赖倒置）；
反向的 `inspector/events` 被 `dispatch-handler` 使用属于「纯逻辑复用」。本次保留该形状，只用
`import type` 保证运行时无环，并把这条例外写进本节，避免后续误判为违规。

### 3.3 状态所有权

| 状态 | 唯一持有者 | 其他模块怎么用 |
| --- | --- | --- |
| 事件环形缓冲 + 订阅者集合 | `core/tracer.ts`（实例由 `capture/main-tracer.ts` 持有） | 通过 `getMainTracer()` 读 |
| 面板订阅表（webContents → 退订函数） | `panel/publisher.ts` | 仅 publisher 内部可写 |
| 面板窗口实例 / 协议注册标志 / control 注册标志 | `panel/window.ts`、`panel/protocol.ts`（各自一项） | 装配层 `panel/index.ts` 只调用，不直接读写 |
| preload 的 stream 映射 + tap 幂等 | `capture/renderer.ts` 的 WeakMap（按 ipc 实例） | 模块外不可见 |
| 面板页面视图状态（groups / 展开态 / 过滤） | `page/app.ts` | `render.ts` 只收参数 |

**封装形式怎么选（类 vs 工厂闭包）**：判据是「有状态才谈封装」，而封装形式由
**是否需要多实例与显式释放**决定。对任一模块问五条：

1. 有实例级可变状态？
2. 有独立于进程的生命周期（需要 `dispose`）？
3. 有需要区分的身份（谁是谁，如按 ipc / 按窗口）？
4. 需要多实现或继承（同接口不同策略）？
5. 需要跨边界序列化（实例会被传出去）？

四条及以上为「是」才值得类；否则工厂闭包 + 明确的状态归属表更直接。

| 模块 | 实例状态 | 生命周期 | 身份 | 多实现 | 跨边界 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| `capture/renderer.ts` | 有（stream 映射 + 每次调用起始时刻） | 与 ipc 实例同寿 | 按 ipc 区分 | 否 | 否 | 工厂闭包 + 每 ipc 共享状态（WeakMap 自动释放） |
| `capture/main.ts` | 有（tracer 引用 + 监听登记） | 与进程同寿 | 进程唯一 | 否 | 否 | 幂等工厂返回能力对象 |
| `capture/emitter.ts` | 无（只包一层「先 record 再 send」） | 每次 invoke 一个 | 无需区分 | 否 | 否 | 纯工厂 |
| `capture/main-tracer.ts` | 就是一个 `RpcTracer` 实例 | 与进程同寿 | 进程唯一 | 否 | 否 | 单例 getter（`RpcTracer` 本身已是类） |
| `panel/publisher.ts` | 有（订阅表） | 与进程同寿 | 按 webContents 区分 | 否 | 否 | 工厂闭包 + 订阅表独占 |

**renderer 为什么仍是闭包**：真正的约束不是「有个对象」，而是**同一 ipc 实例只能注册一次
stream tap**。这个约束必须由注册表回答（`WeakMap<ipc, state>`），改成类后仍要
`RendererCapture.for(ipc)` 的静态注册表，注册表不会消失；而 WeakMap 顺带提供自动释放
（ipc 回收即回收状态），类实例反而引入「谁负责 dispose」的义务，preload 侧没有合适调用点。

**什么时候改主意**：

- 出现多实现（mock / 纯浏览器模式、DevTools 协议源等）→ 先定义 `CapturePort` **接口**，
  工厂返回不同实现；接口不等于必须 class
- 出现多实例 + 独立配置（按窗口采样率 / 脱敏策略）→ 每实例带配置字段与 `dispose()`，类才划算
- 出现显式生命周期（热重载丢弃旧采集器且不泄漏）→ 有调用点承担释放，类才有意义

注意：采集层对象**从不跨进程**，所以这里没有「必须保持纯数据」的约束（那是
`RpcTraceEvent` 的事），判断只看生命周期与多实例。

### 3.4 页面四段流水线

| 段 | 输入 | 输出 | 是否碰 DOM |
| --- | --- | --- | --- |
| `view-model.ts` | 事件数组 / 分组 | 状态、流向、格式化文本、分组结果 | 否 |
| `render.ts` | 分组 + 展开态参数 | HTML 片段字符串 | 否 |
| `app.ts` | 来自 preload 的消息 | 调 view-model / render，写 DOM、管状态 | 是（唯一） |
| `html.ts` | 上述脚本 + style | 完整页面字符串 | 否 |

拼接顺序固定为 `VIEW_MODEL_JS → RENDER_JS → APP_JS`，全部内联在同一个 IIFE 内；
`html.ts` 只负责把三段装进 `<script>`，不再包含业务逻辑。

### 3.5 迁移映射

| 旧路径 | 新路径 | 内容变化 |
| --- | --- | --- |
| `inspector/types.ts` 等 8 个纯逻辑文件 | `inspector/core/*` | 无（仅路径） |
| `inspector/preload-inspector.ts` | `inspector/capture/renderer.ts` | 无 |
| `inspector/main-inspector.ts` | `inspector/capture/main.ts` | 无 |
| `inspector/trace-emitter.ts` | `inspector/capture/emitter.ts` | 无 |
| `inspector/main-tracer.ts` | `inspector/capture/main-tracer.ts` | 无 |
| `inspector/main-panel.ts` | `inspector/panel/{index,protocol,window,publisher}.ts` | 按 3.3 拆职责 |
| `inspector/panel/html.ts` | `inspector/panel/page/{html,style,render,app}.ts` | 按 3.4 拆段；`render` 函数改为收显式展开态参数 |
| `inspector/panel/view-model.ts` | `inspector/panel/page/view-model.ts` | 无 |
| `inspector/panel/preload.cts` | 不变 | 无（产物路径不变） |
| `inspector/index.ts` | 不变 | 仅更新 re-export 路径 |

### 3.6 被否决的替代方案

- **仅目录聚合**（只移动文件、不改内容）：解决了「看得见分层」，但 P1 / P2 仍在，
  `main-panel.ts` 换渲染载体（如 `WebContentsView`）时仍要连带改订阅与协议逻辑，收益有限。
- **折中**（目录 + 拆 `main-panel`，页面不拆）：保留了 440 行单文件，
  CSS / 渲染 / 控制器的修改冲突与 review 成本不变。
- **拆成独立 npm 子包**（`@code-agent/rpc-inspector`）：本包定位是随协议分发的内置能力，
  独立包会引入版本同步与发布链路成本，与 F26 / 生产剥离约定冲突。

## 4. 影响面

**源码 import 更新**

- `src/main/index.ts`：`getMainTracer`、`registerInspectorSchemePrivileges` / `openInspectorPanel` 的路径
- `src/main/bindIpc.ts`：`initMainInspector` → `capture/main`
- `src/main/dispatch-handler.ts`：`events` / `types` → `inspector/core/*`
- `src/preload/transport.ts`：`createTraceId` / `createPreloadInspector` → `core/trace-id`、`capture/renderer`
- `src/inspector/index.ts`：公共导出面 re-export 路径

**测试 import 更新**（仅路径，断言不变）：`test/inspector/*`（sanitize / stream-map / trace-emitter / trace-id /
tracer / truncate / view-model）、`test/main/dispatch-handler`、`test/preload/preload-inspector`

**不变的部分**

- `package.json` 的 `./inspector` export 与 `dist/inspector/index.js` 路径
- 面板 preload 产物 `dist/inspector/panel/preload.cjs`（`panel/preload.cts` 原地不动）
- 协议、事件字段、面板 DOM 结构与交互、`rpc-inspector://panel` 加载链路

## 5. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 页面拆段后拼接顺序错乱，运行期 `undefined` | 固定 `VIEW_MODEL_JS → RENDER_JS → APP_JS`；单测求值内联脚本 + Electron 实测 |
| `render` 改收显式参数后漏传展开态 | 单测覆盖「收起 / 展开 / payload 展开」三种输出 |
| `git mv` 丢失历史 | 全部用 `git mv` 移动，再改内容；提交信息标注为纯重构 |
| 公共导出面漂移 | `index.ts` 保持同名导出；typecheck + 消费方（electron-main）构建回归 |
| 循环依赖 | `core` 零反向依赖；`capture ↔ main` 仅 `import type`；新增依赖靠本节规则自查 |

## 6. 验收方向

- `typecheck` / `test` / `build` 全绿，既有单测数量不减少、断言不放宽
- Electron 实测面板：协议加载、一行一次调用、详情请求/响应、payload 手风琴、流式帧、过滤、
  暂停恢复、清除全部与重构前一致（DevTools 自动打开已改为按需手动唤起）
- 依赖自查：`core/` 无 electron import、无 `capture` / `panel` import；`panel/page/render.ts` 无 DOM 访问
- 生产剥离口径不回退：消费方生产产物 grep 无 inspector 残留（沿用 002 Task 7 清单）

## 7. 不在本次做

- 不改变任何行为、协议、事件结构、产物路径或公共导出面
- 不引入类化封装、构建分包、独立子包
- 不调整 `test/` 目录结构（只更新 import 路径）
- preload `starts` Map 无上限（invoke 永不 resolve 时累积）属行为变更，另开小改动
- 面板 UI 的进一步功能/样式迭代（另开改动）

## 8. 实施记录（回填，2026-11-01）

实际结构与 3.1 一致，无偏差；所有移动均用 `git mv`，内容变化仅限 import 路径与
`main-panel.ts` / `panel/html.ts` 的职责拆分。

**验证结果**

| 项目 | 结果 |
| --- | --- |
| `libs/rpc` `npm run typecheck` | 通过 |
| `libs/rpc` `npm test` | 93 项全通过（重构前 92 项 + 新增「render 展开态为显式参数」1 项） |
| `libs/rpc` `npm run build` | 通过，`dist/inspector/panel/preload.cjs` 产物路径不变 |
| `packages/electron-main` `typecheck` / `npm test` / `build` | 通过，69 项测试全通过 |
| 生产剥离 grep（消费方 `dist` 的 `*.js`） | 无 `RpcTraceEvent` / `rpc:__inspector` / `rpc-inspector` / `openInspectorPanel` / `registerInspectorSchemePrivileges` |
| Electron 面板实测 | 22 项全通过 |

**依赖自查**

- `grep -r "from 'electron'" src/inspector/core` 为空
- `core` 不 import `capture` / `panel`；`capture` 不 import `panel`，对 `main` 层仅 `import type`
- `grep -r "document\." src/inspector/panel/page/render.ts` 为空

**Electron 实测覆盖**（`rpc-inspector://panel` 真实窗口）：协议加载、一行一次调用、
状态 / 耗时 / 帧数展示、统计条、空态、三层配色（`#0a0e14` / `#1b2433` / `#212d41`）、
行展开、payload 手风琴（默认收起）、过滤器、暂停 / 恢复、清除——全部与重构前一致；
面板 DevTools 不再自动打开（2026-11-04 按需关闭），需要时手动唤起。

**已知偏差**：`tsc` 不清理输出目录，`dist/inspector/` 可能残留旧路径产物文件；
属构建产物卫生问题，不影响源码与发布产物，本次未处理。

