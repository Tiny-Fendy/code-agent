# RPC 发布就绪（Phase 2）- 任务拆解 (tasks.md)

> 范围：005 —— 双格式构建、包元数据、对外文档、最小示例。
> 需求见 [spec.md](./spec.md) F1–F16，决策见 [design.md](./design.md) D23–D28。

## 开发顺序

```
Task 1 双格式构建 ──► Task 2 导出与元数据 ──► Task 3 README / CHANGELOG
                                              └─► Task 4 示例工程 ──► Task 5 回归与回写
```

---

## Task 1: 双格式构建（ESM + CJS）

**优先级**：P0  **对应决策**：D23 / D24 / 需求 F1–F5

**任务内容**：

- [x] 新增 `tsconfig.cjs.json`：`module: CommonJS`、`composite: false`、
  `declaration: false`、`outDir: dist/cjs`，include 与主配置一致（含 `.cts`）
- [x] 新增 `scripts/write-cjs-marker.mjs`：写入 `dist/cjs/package.json`
  `{"type":"commonjs"}`
- [x] `package.json` `build` 脚本改为「ESM 构建 → CJS 构建 → 写标记」
- [x] `inspector/panel/protocol.ts`：`resolvePanelPreload()` 改为
  `createRequire(app.getAppPath())` + 向上寻找 `dist` 目录（移除 `import.meta`）
- [x] 确认 `preload.cjs` 在 `dist/inspector/panel/` 与 `dist/cjs/inspector/panel/`
  两处都产出且自包含

**验收标准**：

- `dist/cjs` 中 grep 无 `import.meta`、无顶层 `export ` / `import ` 语句
- `node -e "require('./dist/cjs/protocol.js')"` 通过；ESM `import` 同样通过
- `dist/cjs/package.json` 存在且内容为 commonjs 标记

---

## Task 2: 导出映射与包元数据

**优先级**：P0  **对应决策**：D25 / D26 / 需求 F6–F9

**任务内容**：

- [x] `exports` 每个子路径补 `require` 条件（指向 `dist/cjs/*`），保留
  `types` / `import` / `default`
- [x] 新增 `files`：`dist`、`README.md`、`README.zh-CN.md`、`LICENSE`、`CHANGELOG.md`
- [x] 补 `license`（MIT）、`keywords`、`engines`（`node >= 18`）、
  `repository` / `homepage` / `bugs`
- [x] 新增 `LICENSE`（MIT 全文）

**验收标准**：

- `require.resolve('@code-agent/rpc/main')` → CJS 入口；
  `import('@code-agent/rpc/main')` → ESM 入口
- `npm pack --dry-run` 文件清单不含 `src` / `test` / `examples` / `openspec`

---

## Task 3: README 与 CHANGELOG

**优先级**：P1  **对应决策**：D27 / 需求 F10–F13

**任务内容**：

- [x] `README.md`（英文）：定位、子路径表、安装、main / preload / renderer 快速开始、
  流式用法、mock、Inspector（dev 行为 / 生产剥离 / preload 定位限制）、导出一览、
  兼容性与发布前清单
- [x] `README.zh-CN.md`：与英文版逐节对应
- [x] `CHANGELOG.md`：Keep a Changelog，0.1.0 收录协议 / Unary / Streaming v2 /
  错误模型 / mock / Inspector（含 003 加固、004 重组）
- [x] 文档中所有导出名、子路径、dev 开关与代码逐项核对

**验收标准**：

- 文档内不出现未实现能力（Client Streaming / Bidi 明确标注未开始）
- 快速开始代码可直接运行（与示例工程同构）

---

## Task 4: 最小示例工程

**优先级**：P1  **对应决策**：D28 / 需求 F14–F16

**任务内容**：

- [x] `pnpm-workspace.yaml` 增加 `libs/rpc/examples/*`
- [x] 新建 `examples/electron-basic/`：`package.json`（private、electron + electron-vite、
  `@code-agent/rpc: workspace:*`）、`electron.vite.config.ts`、`tsconfig.json`
- [x] main：`RpcRouter` + `echo`（unary）+ `countdown`（streaming）+ `bindIpc` +
  `registerInspectorSchemePrivileges()` + 打开面板入口
- [x] preload：`exposeRpcTransport()`
- [x] renderer：`createRpcClient`，按钮触发 unary / streaming，显示结果与流帧
- [x] 示例只 import 公开导出面

**验收标准**：

- `pnpm --filter <example> build` 通过
- Electron 启动示例：unary 返回、流式帧递增展示、Inspector 面板可打开

---

## Task 5: 回归与文档回写

**优先级**：P1  **需求 F8（回归）**

**任务内容**：

- [x] `libs/rpc`：`typecheck` / `test` / `build` 全绿
- [x] `packages/electron-main`：`typecheck` / `test` / `build` 通过
- [x] Electron 实测：主工程 Inspector 面板仍可打开（preload 定位未回归）
- [x] 回写 `openspec/systems/rpc.md` §3 包形态（双格式 / 文档 / 元数据）
- [x] 回写 `packages/electron-main/openspec/systems/rpc-communication.md` Phase 2 状态
- [x] 002 `tasks.md`「不在本次做」中 README 一条标注已由 005 完成
- [x] 本 change 状态改为「已实现」，补实际产物与验证记录

**验收标准**：

- 文档描述与 `package.json` / `dist` 实际产物一致
- 无旧结论残留（Phase 2「未启动」等表述全部更新）
