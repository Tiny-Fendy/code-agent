# 执行生命周期（Execution Lifecycle）- 方案

> **状态：待讨论，未排期。**
> 本文只记录方案与待决问题，不含 tasks。待后续讨论收敛后再定优先级与排期。
> 相关背景：日志与可观测性的边界讨论（诊断日志归内核、链路归宿主）。
>
> **2026-12-16 第八期评估结论：不补锚点（暂缓）。** 三类锚点中，
> `turn.start/end` 与 `compact.start/end` 已被第七期的运行轨迹覆盖
> （`run_start` / `end` / `compact` 条目，含 `durationMs`）；
> 唯一仍无来源的是「单次 LLM 请求耗时与 token」，它与 token 数据源缺口同源，
> 应随 `usage` 解析在 provider 层一起补（见第八期 change §5.1），
> 而不是另开一条生命周期通道。触发重新评估的条件：出现无法用现有事件定位的长任务卡顿，
> 或需要按请求统计成本。详见 `packages/electron-main/openspec/changes/010-evaluation-and-v1-closure/change.md` 8.6。

## 1. 定位

内核对外提供**执行生命周期的边界事实**，供宿主组装可观测能力。

三条边界必须先说清楚：

| 不是 | 原因 |
|------|------|
| 不是日志 | 没有级别、没有格式化、没有落地策略 |
| 不是链路 | 不认识 `traceId` / `spanId` / 父子关系 / 采样 |
| 不是 AgentEvent | 事件是业务语义（给 UI），生命周期是工程语义（给宿主/观测） |

内核只感知**阶段**（Turn / Step / LLM 请求 / 压缩），不感知这些阶段会被外部组装成什么。

## 2. 克制原则

> **只补“现有事件完全无法推断的时刻”。**

判定一个锚点是否值得开口，三条同时满足才做：

1. 无法用已有 `AgentEvent` + 时间戳推导；
2. 有独立消费价值（耗时、失败归因、进度）；
3. 字段稳定，不随内核重构变化。

依据该原则，以下**不做**（有现成来源）：

| 候选 | 为什么不做 |
|------|-----------|
| 工具开始 / 结束 | `tool_call_start` / `tool_call_result` 已足够配对 |
| 确认等待 / 决议返回 | 宿主自己实现了 `confirm` 端口，天然知道起止 |
| Step 开始 / 结束 | `message_complete` 已带 step 序号；单步边界可由 LLM 请求 + 工具序列还原 |
| 文本增量 / 内部字段变化 | 量级大、易变、无独立价值 |
| 会话状态转移 | 已有状态机与 `chat.getSession` |

## 3. 最小锚点集合（3 类）

| 锚点 | 补齐的缺口 | 消费价值 |
|------|-----------|---------|
| `turn.start` / `turn.end` | Turn 只有终局 `SendResult`，没有开始时刻 | 一轮往返的总耗时与成功率 |
| `llm.start` / `llm.end` | 只有 `message_complete`（结束），没有开始、单次失败、重试 | 成本（token）、失败归因、重试次数 |
| `compact.start` / `compact.end` | 只有 `context_compact`（结束） | 长任务卡顿归因 |

## 4. 事件形状（草案）

统一信封，字段最小化：

```ts
interface LifecycleEventBase {
  version: 1;              // 契约版本，字段只增不改
  at: number;              // 由 clock 端口生成，宿主自行计算耗时
  sessionId: SessionId;
  turnId?: TurnId;
}

type LifecycleEvent =
  | (LifecycleEventBase & { kind: 'turn.start'; turnIndex: number })
  | (LifecycleEventBase & {
      kind: 'turn.end';
      turnIndex: number;
      outcome: 'completed' | 'finished' | 'llmFailed' | 'maxSteps' | 'aborted';
      steps: number;
    })
  | (LifecycleEventBase & { kind: 'llm.start'; step: number; attempt: number })
  | (LifecycleEventBase & {
      kind: 'llm.end';
      step: number;
      attempt: number;
      status: 'ok' | 'failed' | 'aborted';
      usage?: { input: number; output: number };
      errorMessage?: string;   // 截断，不含请求体
    })
  | (LifecycleEventBase & { kind: 'compact.start'; beforeTokens: number })
  | (LifecycleEventBase & {
      kind: 'compact.end';
      beforeTokens: number;
      afterTokens: number;
      status: 'ok' | 'failed' | 'skipped';
    });
```

约束：

- 不带 `traceId`、不带 `spanId`、不带采样标记；
- 不含消息内容、工具参数、文件路径等敏感数据；
- `at` 由注入的 clock 产生，保证可测试；
- 同步回调，观察者抛错一律吞掉，不影响执行。

## 5. 通道形态

```ts
interface AgentOptions {
  onLifecycle?: (event: LifecycleEvent) => void;
}
```

- 默认 `undefined`，零开销；
- 不引入 sink、不引入级别、不做缓冲；
- Turn 级事实由 `Session` 发出（它拥有 turn 身份），LLM / 压缩由 `Agent` 发出；
- 宿主拿到后自行决定：丢弃、计数、组装 span、写入 Inspector。

模块位置建议：`agent-core/src/lifecycle/`，与 `logging/` 平级，不复用 `Logger`。

## 6. 与现有实现的关系

| 现有 | 变化 |
|------|------|
| `Logger`（诊断） | 不变，继续归内核自有 |
| `AgentEvent` | 不变，不新增工程类事件 |
| `Session` | 在 Turn 边界发 `turn.start` / `turn.end` |
| `Agent` | 在 LLM 请求与压缩边界发锚点 |
| contracts | 不参与；`LifecycleEvent` 从 agent-core 导出 |

## 7. 待决问题

1. Turn 级锚点由 `Session` 发，还是由 `Agent` 统一发？（倾向 Session，turnId 在那里）
2. `llm.end.errorMessage` 是否足以支撑失败归因，还是等 B 阶段的错误分类（`retryable`）一起做？
3. `compact` 锚点是否值得保留——它可以用诊断日志替代，但日志无法被结构化消费。
4. `.version` 是否必要，还是等第一个外部消费者（Inspector）出现再加。
5. 无头宿主的接入方式是否需要额外考虑（当前只按 `AgentOptions` 注入）。

## 8. 不在本方案内

- 链路组装、采样、上报、持久化
- Inspector 面板改造
- 日志体系重构（`Logger` 迁移出 contracts 另议）
- 指标（metrics）与审计（audit）
