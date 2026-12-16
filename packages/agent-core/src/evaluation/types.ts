/**
 * L3 golden task 定义与观测数据结构
 *
 * 设计见 openspec/changes/010-evaluation-and-v1-closure/change.md D-8.5 / D-8.6：
 * 判定只依赖「命令退出码 + 轨迹事实」，模型自述与人工观察不计分。
 *
 * 本模块只是数据结构与纯判定逻辑，不读文件、不跑进程——
 * 任务集由 scripts/l3/tasks/ 承载，编排由 scripts/l3/run.mjs 负责。
 */

/** 一个 golden task 的固定定义 */
export interface GoldenTask {
  /** 稳定 id（目录名一致） */
  id: string;
  /** 人类可读标题 */
  title: string;
  /** 固定基线 commit：任务提示与目标测试都以它为前提 */
  commit: string;
  /** 发给模型的原始需求（自然语言，不含判定细节） */
  prompt: string;
  /** 收尾判定：目标测试注入位置与运行命令 */
  targetTest: { path: string; command: string };
  /** 原测试不回归的判定命令 */
  baselineCommand: string;
  /** 轨迹断言：必须读过的路径片段、必须执行的命令片段 */
  trace: { mustRead: string[]; mustRun: string[] };
}

/** 一次工具调用（轨迹断言的最小事实） */
export interface ToolCallObservation {
  name: string;
  args: Record<string, unknown>;
}

/** 一次 L3 运行的观测结果（由 harness 从 Agent 事件还原） */
export interface RunObservation {
  /** 模型是否主动收尾（finish 工具） */
  finished: boolean;
  /** Agent 终局状态（completed / finished / llmFailed / maxSteps / aborted） */
  status: string;
  /** 思考步数（最大 step） */
  steps: number;
  /** token 用量；provider 未返回 usage 时为 null（见 change.md §5） */
  tokenUsage: number | null;
  /** 墙钟耗时（毫秒） */
  durationMs: number;
  toolCalls: ToolCallObservation[];
  /** 失败原因（非空即视为未完成） */
  error?: string;
}

/** 一条判定命令的结果 */
export interface CommandOutcome {
  exitCode: number;
  output: string;
}

/** 判定输入：任务 + 观测 + 两条命令结果 */
export interface JudgeInput {
  task: GoldenTask;
  observation: RunObservation;
  targetTest: CommandOutcome;
  baseline: CommandOutcome;
}

/** 单条判定项 */
export interface JudgeCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

/** 任务判定结论 */
export interface TaskVerdict {
  taskId: string;
  passed: boolean;
  checks: JudgeCheck[];
}
