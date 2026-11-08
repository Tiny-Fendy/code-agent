# RPC 发布就绪（Phase 2）- 需求规格 (spec.md)

> 所属系统：[RPC 通信机制包](../../systems/rpc.md)
> 状态：**已实现（发布就绪，2026-11-04）**。
> 设计决策见 [design.md](./design.md) D23–D28；任务拆解见 [tasks.md](./tasks.md)。
> 上游计划：[rpc-communication.md Phase 2](../../../../../packages/electron-main/openspec/systems/rpc-communication.md)
> （独立构建 / 最小示例 / 版本与 CHANGELOG / 具备发 npm 条件）。

## 1. 背景

RPC v2（协议 + 流终局机制）与 Inspector（埋点 + 聚合 + 面板）已全部落地，功能稳定。
包当前只满足 workspace 内部消费：`tsc` 单遍 ESM 构建、`private: true`、无 README /
LICENSE / CHANGELOG / 示例工程。Phase 2 目标是把包做到「可对外发布」的状态，
**不新增运行时能力**，只补齐产物形态、包元数据与文档。

## 2. 目标

1. 双格式产物（ESM + CJS）与单份类型声明，消费方无论 `import` 还是 `require` 均可接入
2. 面板 preload 在两种产物布局下都能被正确定位（不再依赖 ESM 专属的 `import.meta`
   定位方式）
3. 包元数据具备发布条件：`files` / `license` / `keywords` / `engines` / 导出映射完整
4. 有对外文档（README 英文主 + 中文版）与 CHANGELOG（0.1.0 首版）
5. 有最小可运行示例工程，演示 unary、streaming 与 Inspector 三件事
6. 既有行为零回退：协议、事件模型、面板、生产剥离口径不变

## 3. 详细需求

### 3.1 产物形态

- F1：构建产出 ESM（`dist/`，现状路径不变）与 CJS（`dist/cjs/`）两种格式，
  两者模块图一一对应，不复制共享单例（禁止打包器把模块内联进各入口）
- F2：类型声明只产出一份（`dist/**/*.d.ts`），CJS 不重复生成 `.d.ts`
- F3：`dist/cjs/` 内的 `.js` 必须按 CommonJS 解析（`dist/cjs/package.json` 标记
  `{"type":"commonjs"}`），且 CJS 产物中不出现 `import` / `export` / `import.meta` 语法
- F4：面板 preload 产物 `preload.cjs` 在 ESM 与 CJS 两种布局下都存在且自包含
  （sandbox preload 不得 require 包内 ESM 模块）
- F5：preload 定位逻辑与模块格式无关：不依赖 `import.meta`，也无法通过该方式定位时
  给出可诊断的失败信息

### 3.2 导出与元数据

- F6：`package.json` 每个子路径导出同时声明 `types` / `import` / `require` / `default`
  （`default` 必须保留，避免 CJS `require.resolve` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`）
- F7：`files` 只包含运行所需内容（`dist`、`README.md`、`README.zh-CN.md`、
  `LICENSE`、`CHANGELOG.md`），不含 `src` / `test` / `examples` / openspec
- F8：补齐 `license`（MIT）、`keywords`、`engines`（Node >= 18）、`repository`、
  `homepage` / `bugs`（如仓库信息可得）
- F9：包名与 `private` 的处理单独列出「发布前检查清单」（包名中性化 + 移除 `private`
  + 版本号确认），本次不擅自改包名、不擅自发布

### 3.3 文档

- F10：`README.md`（英文，主文档）包含：定位、子路径与运行环境对应表、安装、快速开始
  （main / preload / renderer 三段最小代码）、流式用法、mock、Inspector（dev 行为与
  生产剥离）、导出一览、类型与兼容性说明
- F11：`README.zh-CN.md` 为对应中文版，内容与英文版一一对应，不引入英文版没有的承诺
- F12：`CHANGELOG.md` 以 0.1.0 收录当前能力（协议 / Unary / Streaming v2 / 错误模型 /
  mock / Inspector 四轮改动），遵循 Keep a Changelog 的 Added / Changed 分组
- F13：文档描述必须与实现一致（子路径、导出名、dev 开关、生产剥离、面板行为）

### 3.4 示例工程

- F14：`examples/electron-basic/` 为最小可运行 Electron 示例（workspace 私有包）：
  一个 unary 方法 + 一个 server streaming 方法 + 打开 Inspector 面板
- F15：示例覆盖三层接入：main（Router + bindIpc + `registerInspectorSchemePrivileges` /
  `openInspectorPanel`）、preload（`exposeRpcTransport()`）、renderer（`createRpcClient`）
- F16：示例自带启动脚本，构建后可运行；示例不进入发布 `files`

## 4. 非目标

- 不新增运行时能力、不改协议 / 事件结构 / 面板 UI
- 不引入打包器（tsup / rollup）替换构建链；不产出 UMD / 浏览器全局包
- 不做 CI 发布流水线、不注册 npm 账号、不改中性包名、不实际 `npm publish`
- 不做多包 monorepo 版本编排（仅单包版本与 CHANGELOG）

## 5. 验收方向

- `npm run build` 产出 `dist/`（ESM）与 `dist/cjs/`（CJS），`dist/cjs/package.json`
  标记为 commonjs；CJS 产物 grep 无 `import.meta` / 顶层 `export `
- `node -e "require('./dist/cjs/protocol.js')"` 与 ESM `import` 均可用
- 消费方 `require.resolve('@code-agent/rpc/main')` 解析到 CJS 入口，
  `import('@code-agent/rpc/main')` 解析到 ESM 入口
- `typecheck` / `test` 全绿；`packages/electron-main` typecheck / test / build 通过
- Electron 实测：面板仍能打开（preload 定位正常），示例工程可启动并完成一次
  unary + 一次流式调用
- `npm pack --dry-run` 的文件清单符合 F7
