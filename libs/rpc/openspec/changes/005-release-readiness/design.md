# RPC 发布就绪（Phase 2）- 设计方案 (design.md)

> 对应需求：[spec.md](./spec.md) F1–F16。
> 承 [002-rpc-inspector/design.md](../002-rpc-inspector/design.md) 与
> [004-inspector-module-layout/design.md](../004-inspector-module-layout/design.md)，
> 决策编号继续为 **D23–D28**。
> 状态：**已实现（发布就绪，2026-11-04）**。

## 现状与差距

| 维度 | 现状 | 发布要求 |
| --- | --- | --- |
| 构建 | `tsc` 单遍 ESM + d.ts | ESM + CJS 双格式，d.ts 单份 |
| 模块格式兼容 | `panel/protocol.ts` 用 `import.meta.url` 定位 preload | 两种格式都能定位 |
| 包元数据 | `private: true`，无 `files` / `license` / `keywords` / `engines` | 可发布的最小集合 |
| 文档 | 仅有 openspec 内部设计文档 | 对外 README（英/中）+ CHANGELOG |
| 示例 | 无 | 最小可运行工程 |

## D23. 双格式用「两遍 tsc」，不引入打包器

- ESM = 现有 `tsconfig.json`（`composite` + `declaration`），产物路径完全不变
- CJS = 新增 `tsconfig.cjs.json`：`module: CommonJS`、`composite: false`、
  `declaration: false`、`outDir: dist/cjs`
- 构建脚本顺序执行两遍，再写入 `dist/cjs/package.json`（`{"type":"commonjs"}`）

**为什么不选 tsup / rollup**：

1. **共享单例会被复制**。`getMainTracer()` 的 tracer 单例在 `capture/main-tracer.ts`；
   打包器把每个入口各自内联（CJS 不支持 splitting），`./main` 与 `./inspector` 会拿到
   不同副本。两遍 tsc 保持模块图一一对应，天然共享同一实例（与 `sideEffects: false`
   的 tree-shaking 也相容）。
2. **打包器解决不了 `import.meta`**。实测 esbuild 在 `format: cjs` 下把
   `import.meta` 置空（`empty-import-meta` 警告），tsup 的 `shims` 只覆盖
   `__dirname` / `__filename` 方向，不覆盖 `import.meta.url` → CJS 仍需改源码。
3. 打包器引入新依赖与新产物映射（多份 sourcemap、chunk 名），对当前规模是纯成本。

**代价**：`dist` 体积翻倍（同一逻辑两份 JS），可接受；`.d.ts` 不重复。

## D24. preload 定位改为「应用根 + 向上找 dist」

原实现 `createRequire(import.meta.url).resolve('@code-agent/rpc/main')`
在 CJS 布局（`dist/cjs/...`）下不可用，且 `import.meta` 在 CJS 编译期即报
`TS1343`。改为：

```ts
const requireFromApp = createRequire(join(app.getAppPath(), 'package.json'));
const mainEntry = requireFromApp.resolve('@code-agent/rpc/main');
let dir = dirname(mainEntry);
while (basename(dir) !== 'dist' && dirname(dir) !== dir) dir = dirname(dir);
return join(dir, 'inspector', 'panel', 'preload.cjs');
```

- **以应用根为基准**：在 Electron 主进程里 `app.getAppPath()` 在 dev 与打包后都可靠；
  `require.resolve` 会解析到真实路径（pnpm 符号链接默认不保留），从而拿到本包根
- **向上找 `dist`**：ESM 入口是 `<pkg>/dist/main/index.js`，CJS 入口是
  `<pkg>/dist/cjs/main/index.js`，两种布局都收敛到各自的 dist 根，再拼
  `inspector/panel/preload.cjs`
- 两遍构建都为 `.cts` 产出 `preload.cjs`（tsc 的 `.cts → .cjs` 规则），
  各自 dist 根下都有自包含的 sandbox preload（只依赖 `electron`，不 require 包内 ESM）

**否决的替代方案**：

- 双源文件（ESM/CJS 各一份定位实现）：同一职责两份代码，易漂移
- 新增 `exports` 暴露 `preload.cjs` 再 `require.resolve`：为了内部定位扩大公共导出面
- 打包器内联 shim：见 D23 第 2 条

**已知限制**：若消费方把本包完全打进自己的 bundle（不 externalize），运行时不存在
`<pkg>/dist/inspector/panel/preload.cjs`，Inspector 面板无法定位 preload。Inspector 是
dev 工具，该限制在 README 中明示（与 002 D6 的生产剥离口径一致）。

## D25. 导出映射与 CJS 标记

```json
"./main": {
  "types": "./dist/main/index.d.ts",
  "import": "./dist/main/index.js",
  "require": "./dist/cjs/main/index.js",
  "default": "./dist/main/index.js"
}
```

- `default` 必须保留（CJS `require.resolve` 的兜底条件，见 project memory 教训）
- `types` 单份指向 ESM 构建的声明，CJS 消费方同样可用（两种产物签名一致）
- `dist/cjs/package.json` 只含 `{"type":"commonjs"}`，由构建脚本写入；
  不能提交进仓库（`dist` 已被忽略），也不影响包根 `"type": "module"`

## D26. 包元数据与「发布前检查清单」

本次补齐：`files`（`dist` / README ×2 / LICENSE / CHANGELOG）、`license: MIT`、
`keywords`、`engines`（Node >= 18）、`repository` / `homepage` / `bugs`（取仓库信息）。

**不擅自做的两件事**（写入 README 与 CHANGELOG 的发布说明）：

1. **改中性包名**：`@code-agent/rpc` 是内部 scope；对外发布前需换名并同步 README
2. **移除 `private: true`**：包名未定时保留，避免误发；发布前清单里显式列出

## D27. 文档与 CHANGELOG

- `README.md` 英文主文档 + `README.zh-CN.md` 中文版，结构一致：
  定位 → 子路径表 → 安装 → 快速开始（main / preload / renderer）→ 流式 →
  mock → Inspector → 导出一览 → 兼容性 / 生产剥离 → 发布前清单
- 文档只陈述实现已有的事实；不承诺未实现能力（Client Streaming / Bidi 标注为未开始）
- `CHANGELOG.md` 手写，Keep a Changelog 格式，0.1.0 汇总协议、Unary、Streaming v2、
  错误模型、mock、Inspector（含 XSS 加固与模块重组，链接对应 openspec change）
- 不引入 changesets：单包、无自动化发布流水线，手工维护成本更低

## D28. 示例工程形态

`examples/electron-basic/`：

- **workspace 私有包**（`pnpm-workspace.yaml` 增加 `libs/rpc/examples/*`），
  依赖 `"@code-agent/rpc": "workspace:*"`，`private: true`，不进发布 `files`
- **electron-vite** 作为构建/启动工具：与主工程一致，且能正确处理 main / preload /
  renderer 三种运行环境的模块格式（裸包求和 ESM/CJS 差异由它兜住）
- 内容：`echo`（unary）+ `countdown`（server streaming）+ 面板按钮调用
  `openInspectorPanel()`；main 里演示 `registerInspectorSchemePrivileges()` 在
  `app.whenReady()` 之前调用
- 示例只消费公开导出面（`@code-agent/rpc/{main,preload,renderer,protocol}`），
  不引用内部 `src/` 路径——示例同时是导出面的验收

## 验证记录（2026-11-04）

| 验证项 | 结果 |
| --- | --- |
| `libs/rpc` `typecheck` / `test` | 通过 / 93 项全通过 |
| `libs/rpc` `build`（ESM + CJS + 标记） | 通过；`dist/cjs/package.json` 为 `{"type":"commonjs"}`，`preload.cjs` 两份布局均存在 |
| CJS 语法自查 | `dist/cjs` 无 `import.meta` / 无顶层 `import`/`export`（仅注释命中） |
| 导出条件 | 消费方 `require.resolve('@code-agent/rpc/main')` → `dist/cjs/main/index.js`；`import.meta.resolve` → `dist/main/index.js` |
| CJS 运行时 | `require('@code-agent/rpc/main')` 可取到 `RpcRouter`；`require('./dist/cjs/protocol.js')` 正常 |
| `packages/electron-main` | `typecheck` 通过、`test` 69/69 通过、`build` 通过 |
| Electron 实测（面板） | 在示例工程位置打开面板成功，渲染 1 行调用（preload 经 CJS 定位） |
| 示例工程 | `electron-vite build` 通过、`tsc --noEmit` 通过、`electron .` 启动无报错 |
| `npm pack --dry-run` | 仅 `dist` + README ×2 + LICENSE + CHANGELOG，无 `src`/`test`/`examples`/openspec |

## 风险与未覆盖

- **CJS 运行时验证**：只在 Node 侧 `require` 冒烟（`protocol` / `renderer` / `mock`），
  `main` / `preload` 的 CJS 由 electron-vite 示例间接覆盖；不构造纯 CJS Electron 工程
- **`app.getAppPath()` 依赖**：非 Electron 环境调用 `openInspectorPanel()` 本就无意义
  （模块 import electron），不作为支持场景
- **npm 发布本身**（改中性名 / 去 private / 版本打 tag）不在本次范围
- 示例工程增加了 workspace 依赖下载（electron / electron-vite），CI 成本略增
