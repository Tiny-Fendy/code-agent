# 评测：L2.5 录制回放与 L3 任务评测

本文记录四层测试中偏上的两层（基线 §5.1）：**L2.5 录制回放（VCR）** 与 **L3 golden tasks**。
两者的共同目标是「用可执行证据代替人工判断」，区别是成本与依赖：

| 层 | 验证对象 | 依赖 | 速度 | 是否进 `pnpm check` |
| --- | --- | --- | --- | --- |
| L2.5 | 真实 LLM 响应的解析与错误处理 | 录制样本（离线） | 毫秒级 | 是 |
| L3 | 端到端任务是否真的完成 | 真实模型 + 真实工作区 | 分钟级 | 否 |

## 1. L2.5 录制回放（VCR）

### 1.1 接入点

回放接在 **全局 `fetch`** 上（`SSEClient` 默认使用全局 `fetch`），
因此 `OpenAICompatibleProvider` 的 SSE 解析、累积器、错误分类全部走原路径，
生产代码零改动。测试侧用法：

```ts
vi.stubGlobal('fetch', createReplayFetch(cassette));
```

### 1.2 样本格式（`packages/agent-core/src/llm/vcr/`）

cassette 保存「网络到达的原始文本块」，不是解析后的事件：

```json
{
  "cassetteVersion": 1,
  "recordedAt": "2026-12-16T02:10:00.000Z",
  "request": { "method": "POST", "url": "…/chat/completions", "body": "…" },
  "exchanges": [
    { "status": 200, "headers": { "content-type": "text/event-stream" }, "chunks": ["data: {…}\n\n", "data: [DONE]\n\n"] }
  ]
}
```

- `cassetteVersion` 与代码不一致时**构造即报错**——provider 协议变化后旧样本必须重录，不静默回退。
- 非 2xx 用普通文本响应表达，连接失败用 `failure` 表达，回放层不伪造 `SSEClientError`。
- 回放按交换顺序消费；交换耗尽即拒绝（不悄悄复用第一份）。
- 回放过滤 `content-encoding` / `content-length` / `transfer-encoding`：内容已是明文，保留这些头会让消费方误判编码。

### 1.3 样本清单

| 样本 | 覆盖 |
| --- | --- |
| `text-stream` | 注释行、多段文本增量、`[DONE]` |
| `tool-call-stream` | `tool_calls` 按 index 归位、arguments 分三段拼接 |
| `rate-limit-429` | HTTP 错误 → `rate_limit` |
| `malformed-data` | 畸形 JSON → `invalid_output` |
| `broken-stream` | 无 `[DONE]` 且无内容 → `stream_broken` |

### 1.4 录制

```bash
pnpm build:agent
CODE_AGENT_API_KEY=sk-xxx node scripts/record-vcr.mjs \
  --out packages/agent-core/src/llm/vcr/__fixtures__/text-stream.json \
  --prompt "用一句话说明什么是 SSE" [--tools tools.json] [--model deepseek-chat]
```

录制需真实 key 与网络，因此只在显式运行时使用；日常测试只跑回放。
当前仓库内样本按真实响应形态构造，尚未用真实 key 重录（见 change.md §5）。

## 2. L3 golden tasks

### 2.1 任务集

`scripts/l3/tasks/<id>/` 每个目录含：

- `task.json`：提示词、固定 commit、目标测试落点与命令、基线命令、轨迹断言；
- `target.test.ts.txt`：目标测试（判定期才注入工作区，模型看不到）；
- `reference.patch`：参考实现（只用于自检判定链路，不参与评测）。

任务数量 5 个，全部为 agent-core 的小改动（新增接口 / 抽函数 / 新增纯函数），
固定 commit 见各 `task.json`。选择标准：**需求可以在提示词里说清、判定可以完全自动化**。

### 2.2 判定

| 检查项 | 口径 |
| --- | --- |
| `agent-finished` | 正常终局（`finished` / `completed`），无错误 |
| `target-test` | 注入目标测试后命令退出码为 0 |
| `no-regression` | `pnpm build:packages && pnpm check` 退出码为 0 |
| `trace-read:<路径>` | 观测中出现对该文件的 `read_file` 调用 |
| `trace-run:<命令>` | 观测中出现包含该片段的 `run_command` 调用 |

模型自述、代码风格、文本质量一律不计分（蓝图 §4.9）。
基线命令带 `build:packages` 是因为跨包 typecheck / 测试走的是各包 `dist`，
不重建会让模型对 agent-core 的改动在宿主侧「看不见」。

### 2.3 指标

- 解决率 = 通过任务数 / 总任务数；
- 平均步数（最大 step）、平均耗时（墙钟）；
- token：**当前无数据源**——provider 流未解析 usage，记录为 `null` 并在汇总中显式标注
  （`tokenSampleCount`），不把「没有数据」当成 0。接入点见 change.md §5。

### 2.4 工作区隔离

```bash
node scripts/l3/prepare.mjs                 # 在固定 commit 上建 .l3/workspace 并安装依赖、构建各包
node scripts/l3/run.mjs --workspace .l3/workspace --self-check   # 验证判定链路（不需要 key）
CODE_AGENT_API_KEY=sk-xxx node scripts/l3/run.mjs --workspace .l3/workspace   # 真实评测
```

- 工作区是一次性 `git worktree`（`.l3/`，已 gitignore）；每任务结束 `git checkout -- . && git clean -fd` 还原。
- 评测无人值守，工具确认一律放行；隔离靠 worktree 而不是确认。
- `pnpm-lock.yaml` 未入库，依赖安装需要网络或 pnpm store 缓存。
- 整块回收：`git worktree remove .l3/workspace`。

### 2.5 限制

- 真实模型抖动与成本都高：L3 不进 CI、不进 `pnpm check`，只在发布前或大改后手动跑。
- 任务集规模小（5 个），只用于发现「明显退化」，不追求统计显著性。
- 目标测试是隐藏测试：提示词必须把接口与行为写死，否则判定会变成「猜实现」。

## 3. 验收剧本（蓝图 §2）

蓝图的长远目标不写成功能列表，而锁定一条剧本：

> 读代码 → 改 3 个文件 → 跑验证 → 失败 → 自修 → 通过 → 给出 diff → 逐文件审阅 → 回滚。

### 3.1 落点

`packages/electron-main/src/rpc/e2e/__tests__/acceptanceScript.e2e.test.ts`

- **L2 形态**：MockProvider 剧本驱动，工具与文件系统真实执行，工作区是临时目录，零网络、零模型成本。
- 验证命令写进 `.agent/verification.json`，`Run.verification` 走真实识别路径（命令相等才记），
  不是测试里伪造的字段。
- 真实模型走同一条剧本由 L3 承接（§2）：L2 证明链路能走通且可重复，L3 证明模型能自己走通。

### 3.2 剧本步骤与断言

| 步骤 | 观察点 |
| --- | --- |
| 读代码 | `read_file` 成功 |
| 改 3 个文件 | `changeSet.files` 恰为 3 个路径 |
| 跑验证（失败） | `run_command` 结果正文含 `退出码: 1` |
| 自修 | 再次 `edit_file` 只改坏掉的那个文件 |
| 跑验证（通过） | 结果正文含 `退出码: 0`；`Run.verification = passed` |
| 给出 diff | `chat.getRunDiff` 三份差异逐文件可读，含 `-`/`+` 行 |
| 逐文件审阅 | 差异路径集合与变更集一致 |
| 回滚 | `chat.rollbackRun` 后三个文件内容回到本轮之前，差异正文为空 |

轨迹断言：两次 `tool_end(run_command)` 都在，且轨迹序列化后不含文件正文。

### 3.3 运行方式

```bash
pnpm --filter @code-agent/electron-main exec vitest run src/rpc/e2e/__tests__/acceptanceScript.e2e.test.ts
```

首次记录：2026-12-16，1/1 通过（`tool_call_result`、`changeSet`、`verification`、diff、trace、rollback 全链路断言）。

