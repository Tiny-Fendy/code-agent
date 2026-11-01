# Inspector 面板 XSS 加固 - 任务拆解 (tasks.md)

> 范围：003 安全修复 —— 面板渲染侧输出编码 + 上报入口校验 + 渲染输出可验证。
> 需求见 [spec.md](./spec.md) F1–F11，决策见 [design.md](./design.md) D20–D22。

## 开发顺序

先堵出口（渲染侧），再堵入口（上报校验），再补可验证性，最后回填文档。

```
Task 1 渲染侧加固 ──► Task 2 上报入口校验 ──► Task 3 渲染输出可测 ──► Task 4 文档回填
```

---

## Task 1: 渲染侧加固（白名单 + 转义）

**优先级**：P0  **对应决策**：D20 / 需求 F1–F3

**任务内容**：

- [x] `panel/page/view-model.ts`：新增 `rpcStatusClass`，已知状态原样返回，未知值回落 `pending`
- [x] `panel/page/render.ts`：调用行、详情行的状态类名改用 `rpcStatusClass`
- [x] `panel/page/render.ts`：窗口下拉选项的 `value` 与文本补 `esc`

**验收标准**：

- 伪造 `endStatus = 'x" onmouseover="alert(1)'` 渲染结果只出现 `class="status pending"`，
  文本部分引号被转义
- 既有状态（`ok` / `error` / `completed` / `failed` / `aborted` / `stream`）展示不变

---

## Task 2: 上报入口校验（不可信输入收敛）

**优先级**：P0  **对应决策**：D21 / 需求 F5–F11

**任务内容**：

- [x] 新增 `src/inspector/core/sanitize.ts`：`sanitizeTraceEvent(raw: unknown): RpcTraceEvent | null`，
  逐字段重建事件
- [x] 必填字段非法整条丢弃；可选字段非法仅忽略；未声明字段不透传
- [x] `stream-end`：`endStatus` 白名单、`ok` 由终局推导、`error` 仅 `failed` 携带
- [x] `capture/main.ts`：`INSPECTOR_UPLOAD` 监听先校验再 `tracer.record`，
  `webContentsId` 覆盖为 `sender.id`
- [x] `src/inspector/index.ts` 导出 `sanitizeTraceEvent`（保持 electron-free）
- [x] 单测：非对象 / 缺字段 / 非法枚举 / 半截 error / 未声明字段 / `webContentsId` 类型

**验收标准**：

- 伪造 `phase` / `endStatus` / `side` 的上报被丢弃，面板收不到该事件
- 正常 request / response / stream-next / stream-end 事件字段与构造侧一致
- 其它 inspector 单测零改动通过

---

## Task 3: 渲染输出可测（HTML 构建纯函数化）

**优先级**：P1  **对应决策**：D22 / 需求 F1、F4

**任务内容**：

- [x] 把 `esc` / `party` / `transferHtml` / `renderPayloadRow` / `renderDetailRow` /
  `renderCallDetail` / `renderCallRow` / 窗口选项构建移入 `panel/page/render.ts`，
  重命名为 `rpcRender*` / `rpcEscapeHtml`
- [x] `panel/page/app.ts` 只保留 DOM 读写、状态与事件绑定，调用纯函数产出 HTML
- [x] 单测：直接断言渲染输出（状态类名、调用名、payload、`data-key`、窗口 id）
- [x] 单测：端到端组合 `sanitizeTraceEvent` + 渲染，验证伪造上报被拒、合法上报无标签注入
- [x] 单测：`PANEL_HTML` 内联脚本可解析（防抽取重构语法回归）

**验收标准**：

- `pnpm test` 全通过（新增 9 例，共 92 项）
- `pnpm typecheck`、`pnpm build` 通过

---

## Task 4: 文档回填

**优先级**：P1  **对应决策**：D20–D22

**任务内容**：

- [x] 003 `spec.md`：补测试覆盖表与未覆盖项，F4 同步「HTML 构建为纯函数」
- [x] 002 `design.md` D19：补「可验证性」说明
- [x] `openspec/systems/rpc.md` §12：安全边界补 HTML 构建可单测
- [x] 003 `design.md`（D20–D22）与 `tasks.md`（本文件）补齐

**验收标准**：

- 文档描述与代码实现、测试用例一致，无过期结论
