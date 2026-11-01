# Inspector 面板 XSS 加固 - 需求规格 (spec.md)

> 所属系统：[RPC 通信机制包](../../systems/rpc.md)
> 状态：**已实现（安全修复，2026-11-01）**。设计决策见
> [002-rpc-inspector/design.md](../002-rpc-inspector/design.md) 的 D19「面板渲染与上报的安全边界」。

## 1. 背景

面板为独立窗口的零框架 HTML 页面（见 002 spec F15），采用字符串拼接 + `innerHTML` 渲染。
事件字段经 `ipcRenderer.send` 上报到 main，**跨信任边界后运行期没有任何类型约束**，
而 `endStatus`、`service`、`method` 等值会被拼进 HTML 属性 / 文本节点。

具体缺口：状态类名以 `'<span class="status ' + rpcStatusOf(ev) + '">'` 直接拼接，
伪造 `endStatus = 'x" onmouseover="alert(1)'` 即可跳出 `class` 属性，形成 DOM XSS。
面板 CSP 为 `script-src 'unsafe-inline'`（内联脚本为面板运行所必需），不构成兜底；
`default-src 'none'` 也拦不住顶层导航式外带。

安全边界还需要在数据入口收敛：`INSPECTOR_UPLOAD` 监听此前直接把上报对象展开写入聚合器，
任意形状的字段都会进入面板。

## 2. 目标

1. 面板所有进入 HTML 的数据都无法跳出属性或标签，杜绝 DOM XSS
2. 不可信上报在写入聚合器前完成校验与重建，非法形状不进入面板
3. 不改变既有 inspector 行为、协议结构与生产剥离约定

## 3. 详细需求

### 3.1 渲染侧（输出编码）

- F1：进入 HTML 的字段统一经 `esc` 转义（`&` `<` `>` `"`），文本节点与双引号属性均适用
- F2：状态类名不得直接使用原始值，统一经 `rpcStatusClass` 白名单
  （`ok` / `error` / `completed` / `failed` / `aborted` / `stream` / `pending`），未知值回落 `pending`
- F3：窗口下拉选项的 `value` 与文本同样经 `esc`
- F4：HTML 构建与转义属纯逻辑（`panel/view-model.ts` 的 `rpcRender*` 系列），
  DOM 读写留在面板脚本，可脱离 DOM 单测

### 3.2 入口侧（不可信上报校验）

- F5：main 收到 `INSPECTOR_UPLOAD` 后先经 `sanitizeTraceEvent` 重建，再写入 `RpcTracer`
- F6：必填字段（`traceId` / `side` / `service` / `method` / `timestamp`）缺失或类型非法 → 整条事件丢弃
- F7：可选字段（`payload` / `duration` / `error` / `streamId`）非法 → 仅忽略该字段；
  `error` 要求 `code` 与 `message` 均为字符串，半截对象不得进入事件
- F8：未声明字段一律不透传，事件对象按事件模型逐字段重建
- F9：`stream-end` 的 `endStatus` 走白名单（`completed` / `failed` / `aborted`），
  `ok` 由终局推导，`error` 仅在 `failed` 时携带（与 `events.ts` 的构造语义一致）
- F10：`webContentsId` 由 main 强制覆盖为 `sender.id`，上报值不可信
- F11：`sanitizeTraceEvent` 从 `@code-agent/rpc/inspector` 导出，保持 electron-free、可被自定义消费者复用

## 4. 非目标

- 不引入 UI 框架或模板引擎，继续零框架字符串渲染
- 不修改 CSP 的 `unsafe-inline`（内联脚本是面板运行前提），也不放宽 `default-src 'none'`
- 不修改协议类型、`RpcTraceEvent` 结构与既有面板展示行为
- 不对 payload 内容做语义清洗——仍按纯文本 / JSON 转义展示

## 5. 验收方向

- 伪造 `endStatus = 'x" onmouseover="alert(1)'` 的上报被丢弃（或不进入事件），面板不执行任何脚本
- `service` / `method` / `payload` 含 `<img onerror=…>` 等文本时，面板按纯文本展示
- 合法事件（request / response / stream-next / stream-end）经校验后字段与构造侧一致
- 全包 `pnpm test`、`pnpm typecheck`、`pnpm build` 通过，既有 inspector 行为零回退

## 6. 测试覆盖（回填，2026-11-01）

为让渲染输出可断言，HTML 构建从面板 DOM 脚本抽为 `panel/view-model.ts` 的纯函数
（`rpcEscapeHtml` / `rpcRenderCallRow` / `rpcRenderDetailRow` / `rpcRenderPayloadRow` /
`rpcRenderWindowOptionsHtml`），DOM 读写仍留在 `panel/html.ts`。

| 用例所在 | 覆盖需求 | 断言要点 |
| --- | --- | --- |
| `test/inspector/sanitize.test.ts` | F5–F10 | 非对象/缺字段/非法枚举整条丢弃；可选字段非法仅忽略；未声明字段不透传；`stream-end` 的 `ok` 由终局推导；`webContentsId` 仅数字保留 |
| `view-model.test.ts`「rpcStatusClass」 | F2 | 七种已知状态原样返回；`x" onmouseover=…` 回落 `pending` |
| `view-model.test.ts`「rpcEscapeHtml」 | F1 | `& < > "` 全部转义 |
| `view-model.test.ts`「调用行 / 详情行伪造 endStatus」 | F1、F2 | 输出仅含 `class="status pending"`，不含裸 `onmouseover="` |
| `view-model.test.ts`「调用名含标签」 | F1 | `service` 中的 `<img …>` 只以 `&lt;img …` 出现 |
| `view-model.test.ts`「payload 行」 | F1 | 默认收起不渲染内容；展开后 `<script>` 仅以转义文本出现 |
| `view-model.test.ts`「payload 切换 key / 窗口选项」 | F1、F3 | `traceId`、窗口 id 进入属性前已转义 |
| `view-model.test.ts`「端到端」 | F5–F11 | 伪造上报返回 `null`；合法上报渲染后无标签注入 |
| `view-model.test.ts`「面板内联脚本可解析」 | — | 抽取重构后内联脚本无语法错误 |

验证结果：`pnpm test` 92 项全通过（新增 9 例），`pnpm typecheck`、`pnpm build` 通过。

**未覆盖**：未引入 DOM 解析器（如 jsdom），不做「浏览器解析后是否仍存在事件处理器属性」的断言；
真实窗口的手风琴/筛选交互仍依赖 Electron 手工验收。
