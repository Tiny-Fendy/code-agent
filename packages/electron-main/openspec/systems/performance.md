# 性能基线（三项）

本文记录工程基线 §9.1 的三条指标：**冷启动**、**事件转发延迟**、**长会话堆内存**。
只定我们控制得了的部分：LLM 的 TTFT、网络抖动、模型输出速度都不入指标。

## 1. 口径与脚本

| 指标 | 口径 | 脚本 | 基线 |
| --- | --- | --- | --- |
| 冷启动 | 进程启动（`process.uptime()` 起点）→ 窗口首次 `did-finish-load` | `scripts/perf/cold-start.mjs` | < 2s |
| 事件转发延迟 | 主进程 RPC 帧发出 → 渲染端 Transport 收到（进程内 loopback，不含 Electron IPC 与 React 渲染） | `scripts/perf/event-latency.mjs` | < 50ms |
| 长会话堆内存 | 同一 Agent 连续 200 轮假对话，每 10 轮强制 GC 后采样 `heapUsed` | `scripts/perf/heap.mjs` | 无单调增长 |

用法：

```bash
pnpm build:packages
node scripts/perf/event-latency.mjs --frames 500
node scripts/perf/heap.mjs --rounds 200

pnpm build:electron
node scripts/perf/cold-start.mjs --runs 5
```

冷启动打点由主进程在 `CODE_AGENT_PERF=1` 时输出（`AppBootstrap.reportColdStart`），
输出一行结果后退出；生产运行不进入该分支。

## 2. 首次记录（2026-12-16，macOS，开发机）

| 指标 | 结果 | 基线与判读 |
| --- | --- | --- |
| 冷启动 | 温热 5 次中位数 **1358.7ms**（1351 / 1355 / 1359 / 1364 / 1539）；首次冷缓存 **2268.3ms**；开启 `sandbox: true` 后复测 3 次中位 **1341.7ms** | 温热满足 < 2s；冷缓存首次超线约 13%，见 §3 |
| 事件转发延迟 | 500 帧：中位 **0.000ms**、p95 **0.001ms**、最大 0.584ms | 满足 < 50ms（该层只测转发开销） |
| 长会话堆内存 | 20 次采样：12.45MB → 13.01MB；前 1/4 均值 12.47MB，后 1/4 均值 12.91MB，差 0.45MB；斜率 0.30MB / 100 轮 | 无单调增长趋势；增量来自会话历史本身 |

补充说明：

- 冷启动前三次（2290 / 2268 / 1500ms）是在刚构建完、系统缓存未热时测得；
  之后 5 次稳定在 1.35–1.54s。判据只做量级判断，不设硬门槛。
- 事件转发在进程内 fan-out 上接近计时器精度，说明转发链路本身不是瓶颈；
  **渲染耗时不在该脚本内**，UI 侧真实时延需要打开 RPC Inspector 读两侧时间戳。
- 堆内存用例不经过 LLM，用 MockProvider 灌 200 轮；`run_command` 等真实工具不参与，
  因此结论只覆盖会话 / 上下文 / 事件链路的内存行为。

## 3. 已知限制

- 冷缓存首次启动超 2s：可能来自 Electron 二进制加载、单包 2.9MB 的 renderer 产物解析与
  macOS 首次签名校验；未做拆包，属后续优化项。
- 事件转发指标不含 IPC 与渲染，不能直接当成「用户可感知延迟」；真实链路需要 Inspector 人工读数。
- 测量噪声大（同类机器、同一会话内的多次运行才有可比性），只在同机前后对比时使用。
