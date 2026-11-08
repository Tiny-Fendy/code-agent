# 安全编码规范

> 本文件是项目的**安全基线与执行细则**。[根目录 Agent.md](../../Agent.md) 已将安全定为最高优先级，这里给出可落地的条例。
> 适用范围：`packages/`、`libs/` 下的全部代码、脚本、配置与构建产物。

## 0. 总则

**优先级：安全 > 功能 > 性能 > 进度。** 任何冲突场景下安全优先，不允许以"先跑通再说"为由降低安全基线。

五条贯穿全项目的原则：

1. **默认拒绝（fail closed）**：校验失败、状态未知、异常未分类时一律拒绝执行，不做"宽松放行"。
2. **最小权限**：能只读就不写，能限定目录就不放开全局，能不开的窗口/端口/协议一律不开。
3. **纵深防御**：不依赖单一校验点。参数校验 + 路径约束 + 权限确认 + 输出脱敏层层设防。
4. **零信任输入**：用户输入、LLM 输出、工具执行结果、文件内容、网页内容、第三方包全部视为**不可信数据**。
5. **信任边界显式化**：每一处跨边界（渲染进程↔主进程、应用↔网络、应用↔LLM）都必须写明"谁是可信的、校验在哪一层做"。

## 1. 安全红线（不可妥协）

以下条目**违反即阻断合入**，没有例外、不允许临时注释掉：

| # | 红线 | 说明 |
|---|------|------|
| R1 | 禁止提交或打印密钥 | API Key、Token、私钥不得进入仓库、日志、错误信息、崩溃上报、测试快照 |
| R2 | 禁止关闭 Electron 安全开关 | `contextIsolation` 必须为 `true`，`nodeIntegration` 必须为 `false`，不启用 remote 模块；`sandbox` 不得为省事关闭，受控 preload 确需 Node 能力时必须写明理由并评审 |
| R3 | 禁止向渲染进程暴露原始 Node / Electron 能力 | preload 只暴露**收敛后的窄接口**（当前为单一 `transport`），不得暴露 `ipcRenderer`、`fs`、`child_process`、`require` |
| R4 | 禁止动态执行不可信内容 | 不 `eval`、不 `new Function`、不按外部输入动态 `require`/`import`、不执行 LLM 生成的代码 |
| R5 | 禁止渲染未经净化的 HTML | 不用 `dangerouslySetInnerHTML` 处理不可信内容；Markdown 渲染必须做标签/属性白名单过滤 |
| R6 | 禁止绕过路径守卫 | 所有文件读写必须经 `PathGuard` 约束在项目根内；不得直接拼接用户/LLM 提供的路径 |
| R7 | 禁止未经确认执行破坏性操作 | 写文件、改文件、执行命令、抓取网页等必须走 `requiresConfirmation`；确认不可自动放行 |
| R8 | 禁止把 LLM / 工具输出当指令 | 工具结果、文件内容、网页内容只能作为**数据**回灌，不得被当作 system 指令或可执行代码 |
| R9 | 禁止放宽 CSP | 生产环境不允许 `unsafe-eval`、`unsafe-inline`（确有内联需求用 nonce/hash） |
| R10 | 禁止无校验、无白名单的 IPC | 通道固定为 `rpc:invoke` / `rpc:stream`；服务与方法必须白名单；参数必须运行时校验 |
| R11 | 禁止无约束的网络访问 | `web_fetch` 仅允许 `http`/`https`，阻断私网/回环地址，限制重定向、响应体积与时长 |
| R12 | 禁止遗留调试后门 | 生产构建不得残留调试端口、远程调试开关、测试后门、默认放行的确认逻辑；dev-only 代码必须编译期消除 |

## 2. 任务级安全评估（每个任务必做）

开始编码前，先在方案或 PR 描述里回答五个问题。**未完成评估不得进入实现**：

1. **信任边界**：这次改动跨了哪条边界？边界哪一侧可信？
2. **新增输入**：新增了哪些外部输入（用户、LLM、网络、文件、IPC）？分别如何校验？
3. **新增能力**：是否新增了文件写、命令执行、网络请求、权限提升？最小化到什么程度？
4. **最坏后果**：若被恶意利用，最坏能造成什么（数据泄露 / 任意文件写 / 任意命令执行 / 权限绕过）？
5. **缓解与验证**：用什么措施挡住？用什么测试证明挡住了？

高风险变更（涉及 R4–R11）必须额外给出**攻击路径描述 + 对应负向测试用例**。

## 3. Electron 安全基线

### 3.1 窗口配置

```ts
new BrowserWindow({
  webPreferences: {
    preload: path.join(__dirname, '../preload/index.mjs'),
    contextIsolation: true,   // 必须
    nodeIntegration: false,   // 必须
    sandbox: false,           // preload 需 Node 能力时保持 false 仅限受控 preload
  },
});
```

- `sandbox: false` 属于受控例外：仅因 preload 需要 Node 能力实现哑管道，且必须在代码注释与安全评估中写明理由；**不得借此在渲染进程暴露任意 API**。
- 生产环境不打开 DevTools；`webContents.openDevTools()`、React DevTools 扩展加载必须被 `import.meta.env.MODE === 'development'` 包裹。

### 3.2 导航与新窗口

- `will-navigate` / `will-redirect` 拦截非同源跳转，一律阻止或交外部浏览器。
- `setWindowOpenHandler` 默认 `deny`，仅对白名单 scheme 允许且强制 `noopener`。
- 不使用 `<webview>`；确需嵌入时 `will-attach-webview` 必须清洗 `webPreferences`。

### 3.3 权限与会话

- `session.setPermissionRequestHandler` 默认拒绝摄像头、麦克风、地理位置、通知等未使用能力。
- 不加载远程页面到持有 preload 的窗口；页面来源只允许本地打包资源或 dev server。

### 3.4 自定义协议

- `protocol.registerSchemesAsPrivileged` 只授予必要能力，不授予 `bypassCSP`、`allowServiceWorkers` 等无关特权。
- `protocol.handle` 中对请求路径做**白名单/规范化**校验，禁止把 URL 直接映射为任意文件读取。

## 4. IPC / RPC 安全

- **通道固定**：仅 `rpc:invoke` 与 `rpc:stream`，禁止业务层自建通道或动态通道名。
- **服务白名单**：`RpcRouter` 以 `MainServices` 键集合校验注册，键不符启动即失败。
- **方法白名单**：只允许契约中声明的方法；拒绝 `__proto__`、`constructor`、`prototype` 等原型链键（防原型污染）。
- **参数校验**：IPC 收到的参数视为不可信——做类型、必填、长度、枚举、编码校验；禁止把对象直接展开进危险 API。
- **错误信封**：对外只返回业务错误码与安全文案；堆栈、绝对路径、内部实现细节不得透出渲染进程。
- **流资源上限**：每个流必须有终局、可取消、可超时；异常路径也要清理句柄，防止资源耗尽。
- **日志脱敏**：Inspector / logger 中的参数需截断并对 `apiKey`、`authorization`、`token`、`cookie` 等字段做脱敏。

## 5. 文件系统

- 所有路径先 `path.resolve`，再用 `PathGuard` 校验**规范化后**的绝对路径在项目根前缀内；同时拒绝 `..`、空字节、Windows 盘符/UNC 变体。
- 解析符号链接（`realpath`）后再校验一次，防止 symlink 逃逸；不跟随指向根外的链接。
- 写入使用**临时文件 + rename** 的原子方式，失败不留半成品；读写在大小上限内（如单文件 10 MB）并显式处理二进制。
- 不把用户提供的路径直接传给 `fs`；不信任"看起来像相对路径"的输入。
- 临时文件用系统安全目录，权限最小化，用后清理。

## 6. 命令执行

- **必须确认**：`run_command` 一律 `requiresConfirmation`，不提供"记住本次选择"的静默放行。
- **参数化**：优先 `spawn(cmd, args[])`，禁止把不可信内容拼进 shell 字符串；确需 shell 时对参数做转义并限制字符集。
- **工作目录**：`cwd` 必须落在项目根内。
- **环境变量**：子进程环境清洗，不继承 API Key 等敏感变量。
- **超时与终止**：设置超时并终止整个进程组（含子进程），防止孤儿进程。
- **输出限制**：stdout/stderr 截断（按字节/行数），避免日志爆炸与内存耗尽。
- **命令白名单/黑名单**：高危模式（`rm -rf`、`curl | sh`、`chmod 777`、`dd`、重定向到系统目录等）默认拦截或强制二次确认。

## 7. Agent / LLM 安全

**核心认知：模型不是可信执行者，模型输出是数据不是命令。**

- **提示注入防护**：网页内容、文件内容、工具输出在进入上下文时明确标注为"外部数据"，不得拼进 system 指令区；对"忽略之前的指令"类内容不做特殊信任。
- **破坏性操作确认**：工具层 `requiresConfirmation` 是最后一道闸，不能被 LLM 的参数或文案绕过；确认回调未注入时**拒绝**（fail closed），不得默认放行。
- **参数校验**：工具参数以 TypeBox schema 为单一事实来源，执行前校验；未知字段拒绝（`additionalProperties: false`）。
- **输出净化**：工具结果回灌前截断、去除控制字符；HTML 内容转纯文本/Markdown。
- **资源约束**：`maxSteps`、单次调用的超时、LLM 请求超时、token/费用上限必须显式配置。
- **模型输出不落地执行**：不把模型生成的 shell 命令、代码片段直接执行；一律走确认 + 白名单校验。
- **上下文脱敏**：压缩摘要与日志中不得保留密钥、凭据、隐私数据。

## 8. 网络请求

- **scheme 白名单**：仅 `http` / `https`；拒绝 `file:`、`data:`、`javascript:`、`ftp:` 等。
- **SSRF 防护**：阻断回环、私网网段、链路本地地址；解析重定向后再次校验目标；禁止访问本机敏感端口。
- **限制**：重定向次数、响应体积、总时长、并发数都要有上限。
- **TLS**：不关闭证书校验；不为调试设置 `rejectUnauthorized: false`。
- **凭据**：请求不自动携带本地登录态/系统凭据；`baseUrl` 必须是 http(s) 且显式配置来源。

## 9. 前端渲染

- React 默认转义即可满足大部分场景；**不新增** `dangerouslySetInnerHTML`。
- Markdown 渲染链路固定为 `react-markdown` + 插件白名单；需要渲染原始 HTML 时必须接 `rehype-sanitize` 且 schema 最小化。
- 外链统一 `rel="noopener noreferrer"`，`target="_blank"` 需确认来源。
- URL 使用前校验 scheme（禁止 `javascript:`、`vbscript:`、非常规 `data:`）。
- 自定义协议面板（Inspector）与页面通信时校验 `event.origin` 与 `event.source`，不接受通配 `*` 目标。
- 错误提示只展示安全文案，不展示堆栈与内部路径。
- 不把敏感数据写入 `localStorage` / `sessionStorage`；API Key 只存主进程配置。

## 10. 数据与隐私

- API Key 存于主进程 `userData`，文件权限最小化（类 Unix `0600`；Windows 依赖用户目录 ACL）；渲染进程仅在设置表单中短暂持有，可经 `config.get` 回显，但不得写入 `localStorage` / `sessionStorage` / `indexedDB`。
- 加密可用时 `config.json` 及其 `.bak` / tmp 不保留 apiKey 明文（已验证，见 `electron-main/openspec/systems/storage.md` §8.4）；`safeStorage` 不可用时按显式降级保留明文，并在设置页告警。
- 会话内容、文件内容、命令输出属于敏感数据：日志默认截断，导出/上报需显式开启。
- 不采集遥测；确需统计时必须匿名化并默认关闭。

## 11. 依赖与供应链

- 提交 lockfile，安装使用锁定版本。
- 定期 `pnpm audit`；高危漏洞优先升级或移除。
- 新增依赖前评估：维护活跃度、下载量、是否含 postinstall、请求的权限是否合理。
- `onlyBuiltDependencies` 白名单只允许明确需要的包（当前仅 electron），新增需评审。
- 禁止从不可信源（URL/tarball）直接安装依赖。

## 12. 安全测试要求

- **每个安全修复必须配回归测试**，且测试要能"红→绿"：先证明漏洞存在，再证明修复生效。
- 负向用例必须覆盖：路径越界（`../`、绝对路径、symlink）、命令注入、超长输入、恶意 scheme、原型污染键、超大响应、非法 UTF-8。
- 不得为了让测试通过而 mock 掉安全校验逻辑本身。
- 安全测试不得写入真实用户目录，使用临时目录并在结束后清理。

## 13. 提交前检查清单

- [ ] 本任务的信任边界与新增输入已在方案中写明
- [ ] 新增/修改的路径访问都经过 `PathGuard`
- [ ] 新增的外部数据（LLM/文件/网页）按不可信数据处理
- [ ] 破坏性能力都走确认，且确认未注入时默认拒绝
- [ ] 无密钥、无敏感字段进入代码/日志/测试快照
- [ ] 无 `eval` / `new Function` / 动态执行
- [ ] 无新增 `dangerouslySetInnerHTML`；HTML 渲染已净化
- [ ] IPC 参数有运行时校验，通道/服务/方法在白名单内
- [ ] 网络请求有 scheme、私网、体积、时长限制
- [ ] 错误响应不泄露堆栈与内部路径
- [ ] 新增依赖已评估，lockfile 已更新
- [ ] 相关负向测试已补充

## 14. 漏洞处理流程

1. **先止损**：能关就关、能加确认就加确认，优先阻断利用路径，再谈修复方案。
2. **定影响面**：确认受影响的能力、数据与用户场景，评估是否需要清理已泄露数据。
3. **修复 + 回归**：修复必须带能复现原漏洞的测试；修复后复查同类的其他调用点，避免只堵一处。
4. **记录**：在对应 `openspec/changes/` 或 `systems/` 文档记录问题、根因与防线，防止回退。
5. **复盘**：若属于流程缺失（如缺少确认、缺少校验），把规则补进本文件与根 Agent.md 的约定中。
