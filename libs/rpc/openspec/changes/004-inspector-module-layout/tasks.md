# Inspector 模块结构重组 - 任务拆解 (tasks.md)

> 范围：`libs/rpc/src/inspector` 内部子模块划分与配合方式（纯结构重构，行为零变化）。
> 决策依据见 [design.md](./design.md) 第 2–3 节；行为契约见
> [002-rpc-inspector/spec.md](../002-rpc-inspector/spec.md)。

## 开发顺序

先建立 `core` 与 `capture` 的物理边界（纯移动 + 更新 import，不改逻辑），
再拆 `panel` 的窗口/协议/订阅职责，最后拆页面四段，收尾回写文档与全量回归。

```
Task 1 core 目录 ──→ Task 2 capture 目录 ──→ Task 3 panel 窗口/协议/订阅 ──→ Task 4 panel 页面四段 ──→ Task 5 文档+回归
```

建议分两次提交，便于 review：Task 1–2（纯移动与 import 更新）；Task 3–5（职责拆分 + 文档）。

---

## Task 1: `core/` 目录（纯逻辑与契约）

**优先级**：P0  **对应决策**：3.1 / 3.2

**任务内容**：

- [x] `git mv` 8 个 electron-free 文件到 `src/inspector/core/`：
  `types.ts` / `events.ts` / `sanitize.ts` / `truncate.ts` / `tracer.ts` / `trace-id.ts` /
  `stream-map.ts` / `channels.ts`
- [x] 更新 `core` 内部相对 import（`./types.js` 等保持同目录，`../protocol.js` 变为 `../../protocol.js`）
- [x] 更新外部 import：`src/main/dispatch-handler.ts`、`src/main/index.ts`、`src/preload/transport.ts`、
  `src/inspector/index.ts`
- [x] 更新 `test/inspector/*` 的 import 路径（sanitize / stream-map / trace-id / tracer / truncate）
- [x] 自查：`core/` 无 `import electron`、无 `import ../capture`、无 `import ../panel`

**验收标准**：

- `typecheck` / `test` 全绿，断言零改动
- `grep -r "from 'electron'" src/inspector/core` 为空

---

## Task 2: `capture/` 目录（事件采集）

**优先级**：P0  **对应决策**：3.1 / 3.2 / 3.3

**任务内容**：

- [x] `git mv`：`preload-inspector.ts` → `capture/renderer.ts`、`main-inspector.ts` → `capture/main.ts`、
  `trace-emitter.ts` → `capture/emitter.ts`、`main-tracer.ts` → `capture/main-tracer.ts`
- [x] 更新 `capture` 内部 import（`./events.js` → `../core/events.js` 等）
- [x] 更新外部 import：`src/main/bindIpc.ts`、`src/main/index.ts`、`src/preload/transport.ts`、
  `src/inspector/index.ts`
- [x] 更新 `test/preload/preload-inspector.test.ts`、`test/main/dispatch-handler.test.ts`、
  `test/inspector/trace-emitter.test.ts` 的 import 路径
- [x] 自查：`capture/` 不 import `panel`；对 `main` 层仅 `import type`

**验收标准**：

- `typecheck` / `test` 全绿，断言零改动
- 事件形状、上传通道、`webContentsId` 覆盖行为与重构前一致

---

## Task 3: `panel/` 职责拆分（窗口 / 协议 / 订阅）

**优先级**：P1  **对应决策**：P1 / 3.3

**任务内容**：

- [x] `git mv` `main-panel.ts` → `panel/index.ts`，按职责拆出：
  - [x] `panel/protocol.ts`：`SCHEME` / privileges 注册 / `protocol.handle` / 面板 preload 定位
    （保持 `dist/inspector/panel/preload.cjs` 解析逻辑与 `default` 条件说明）
  - [x] `panel/window.ts`：窗口创建 / 幂等聚焦 / 默认 `openDevTools`
  - [x] `panel/publisher.ts`：订阅表 + 快照 + 广播 + control 通道（`subscribe` / `clear`）
  - [x] `panel/index.ts`：仅装配（dev 守卫 + 调用上述三者），导出面不变
- [x] 三份注册标志与订阅表的归属按 design 3.3 落实，`window.ts` / `protocol.ts` 不碰事件
- [x] 更新 `src/main/index.ts` 的导出路径

**验收标准**：

- `typecheck` / `test` 全绿
- Electron 实测：面板打开、快照 + 增量、暂停恢复后重新 subscribe、清除广播均正常
- 多面板同开与重复 subscribe（只重发快照、不重复登记）行为不变

---

## Task 4: `panel/page/` 页面四段拆分

**优先级**：P1  **对应决策**：P2 / 3.4

**任务内容**：

- [x] `git mv` `panel/html.ts` → `panel/page/html.ts`，`panel/view-model.ts` → `panel/page/view-model.ts`
- [x] 抽出 `page/style.ts`（`PANEL_CSS`，样式内容不变）
- [x] 抽出 `page/render.ts`：`party` / `flowHtml` / `transferHtml` / `renderPayloadRow` /
  `renderDetailRow` / `renderCallDetail` / `renderCallRow` / `renderWindowOptions`
  - [x] 展开态改为显式参数（`open` / `openPayload`），函数不读模块级 `state`、不访问 DOM
- [x] 抽出 `page/app.ts`：状态（groups / tbodies / expanded / openPayload / filters / windows）、
  `ingest` / `schedule` / `rebuild` / `resetState` / `setPaused`、DOM 接线与 `api.onEvent` 分发
- [x] `page/html.ts` 仅装配：`<style>` + `<script>`（`VIEW_MODEL_JS → RENDER_JS → APP_JS` 顺序固定）
- [x] 更新 `test/inspector/view-model.test.ts` 的 import 路径；补 render 段输出断言
  （收起 / 行展开 / payload 展开三种）

**验收标准**：

- `typecheck` / `test` / `build` 全绿
- Electron 实测：一行一次调用、详情请求/响应、payload 手风琴、流式帧、过滤、暂停/清除、默认 DevTools
  与重构前完全一致（含配色分层）
- `grep -r "document\." src/inspector/panel/page/render.ts` 为空

---

## Task 5: 文档回写 + 全量回归

**优先级**：P1  **对应决策**：第 4 / 5 节

**任务内容**：

- [x] 回写 `002-rpc-inspector/design.md` D1 模块表（旧路径 → 新路径）、D18 / D19 的模块路径引用
- [x] 回写 `002-rpc-inspector/tasks.md` 中出现的文件路径（Task 2–8 清单）
- [x] 回写 `openspec/systems/rpc.md` §12 的模块与职责描述（若涉及路径）
- [x] 本 change 状态改为「已实现」，补充实际测试数与 Electron 实测记录
- [x] 全仓回归：`typecheck`、`test`、`build`
- [x] 消费方生产产物 grep 零残留（沿用 002 Task 7 的清单与口径）

**验收标准**：

- 文档中的模块路径与代码一致，无残留旧路径（`main-panel.ts` / `preload-inspector.ts` 等）
- 全包测试、typecheck、build 通过；Electron 面板功能零回退

---

## 不在本次做

- 行为、协议、事件结构、产物路径、公共导出面的任何变更
- preload `starts` Map 上限（行为变更，另开改动）
- `test/` 目录重组（仅更新 import 路径）
- 面板功能与样式迭代
