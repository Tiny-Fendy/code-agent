# Inspector 面板 XSS 加固 - 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) F1–F11。
> 承 [002-rpc-inspector/design.md](../002-rpc-inspector/design.md) D19，决策编号继续为 **D20–D22**。
> 状态：**已实现（安全修复，2026-11-01）**。

## 问题定位

```
preload 埋点 ──IPC(INSPECTOR_UPLOAD)──► main 聚合（无校验） ──IPC──► 面板窗口
                                                                      │
                                                        字符串拼接 + innerHTML
```

两个缺口：

1. **出口未编码**：`'<span class="status ' + rpcStatusOf(ev) + '">'` 把上报值直接放进 `class`，
   伪造 `endStatus = 'x" onmouseover="alert(1)'` 可跳出属性。
2. **入口无校验**：上报对象被 `{ ...payload, webContentsId }` 原样展开写入聚合器，
   任意形状字段都会流到面板。

CSP 不能兜底：`script-src 'unsafe-inline'` 是面板内联脚本的运行前提；
`default-src 'none'` 也管不住顶层导航式外带。

## D20. 渲染侧：状态标识符走白名单，文本走转义

- 进入 HTML 的**文本**一律经 `rpcEscapeHtml`（`&` `<` `>` `"`）。属性统一用双引号，
  故无需处理单引号。
- 进入 `class` 的**状态**不是文本而是标识符，不能靠转义解决——转义后 `&quot;` 仍是合法
  class 字符，语义上也不该接受任意值。改为 `rpcStatusClass` 白名单，未知值回落 `pending`。
- 窗口下拉选项的 id 来自上报事件，`value` 与文本都要转义。

否决的替代方案：

- 收紧 CSP：内联脚本为面板运行前提，收紧等于重写面板。
- 只加 `esc`：`class` 值仍可被塞入任意标识符（如 `hidden`），属于逻辑注入。
- 全面改用 DOM API：改动面大、收益在当前拼接式渲染下不明显（D7 仍约定零框架）。

## D21. 入口侧：逐字段重建，而非「校验后透传」

`sanitizeTraceEvent` 不复用原对象，而是按 `RpcTraceEvent` 逐字段重建：

| 字段类别 | 处理 |
| --- | --- |
| 必填（traceId / side / service / method / timestamp） | 缺失或类型非法 → 整条丢弃 |
| 可选（payload / duration / streamId / error） | 非法 → 仅忽略该字段，不丢整条 |
| 未声明字段 | 一律不保留（避免夹带） |

补充约定：

- `stream-end` 的 `endStatus` 走白名单，`ok` 由终局推导，`error` 仅在 `failed` 时携带，
  与 `core/events.ts` 的构造语义一致。
- `webContentsId` 在 main 接收处强制覆盖为 `sender.id`，上报值不可信。
- 校验放在 main 接收处而非 preload：信任边界在 IPC 接收侧；消费者也可能自建上报者。
- 可选字段非法只忽略而非丢弃整条，是为了让一条坏字段不至于让整次调用从面板消失。

## D22. HTML 构建纯函数化，使渲染输出可验证

原实现中 `esc` / `renderCallRow` 等函数封闭在面板 IIFE 内，只能靠阅读代码判断安全性。
本次把**全部 HTML 字符串构建**移入 `panel/page/render.ts`（仍是内联进页面的 JS 源码）：

- 纯函数，只依赖事件数据与展开态参数（`open` / `openPayload`）；
- `panel/page/app.ts` 只保留 DOM 读写、状态与事件绑定；
- 单测用 `new Function(VIEW_MODEL_JS + RENDER_JS)` 取到 `rpcRender*`，直接断言生成字符串；
- 面板内联脚本另加「可解析」断言（`PANEL_HTML` 抽 `<script>` 段 `new Function` 编译），
  防止抽取重构引入语法回归。

不引入 jsdom：当前是字符串拼接模型，断言「输出中不含裸标签 / 裸属性引号」已能覆盖本次威胁；
浏览器解析后的 DOM 断言作为未覆盖项记录，避免为一个修复引入运行时依赖。

## 残余风险与未覆盖

- 面板窗口 `sandbox: true` + `contextIsolation: true`，仅暴露 `onEvent / subscribe / clear`，
  即使注入成功也无法越出面板获得 Node 能力。
- 顶层导航式数据外带未做阻断（面板仅开发构建下自动打开，风险窗口有限）。
- 未覆盖：DOM 解析断言、真实窗口的手风琴 / 筛选交互（依赖 Electron 手工验收）。
