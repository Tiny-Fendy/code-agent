/**
 * 验证路径契约（宿主探测 → 渲染侧首次确认）
 *
 * 边界：探测只产出「建议命令」，不自动执行；用户确认后由宿主写入
 * 工作区 `.agent/verification.json`（模型写工具被 PathGuard 拒绝）。
 */

/**
 * 命令来源（provenance，决定 UI 提示语与优先级说明）
 *
 * 只描述「这条命令是怎么被找到/输入的」，不表示配置状态；
 * 「已有人工覆盖」由 `VerificationSetup.status === 'configured'` 表达。
 */
export type VerificationSource =
  /** 项目记忆：`AGENTS.md` 中的约定行 */
  | 'memory'
  /** CI 配置中实际执行的测试命令 */
  | 'ci'
  /** 标记文件探测（lockfile / 构建清单等） */
  | 'marker'
  /** 用户手工输入（确认时覆盖建议值） */
  | 'manual';

/** 已确认的验证命令（`.agent/verification.json` 的落盘形状） */
export interface VerificationConfig {
  /** 形状版本，便于后续演进 */
  version: 1;
  /** 完整命令串，交给 `run_command` 原样执行 */
  command: string;
  source: VerificationSource;
  /** 用户确认时间（epoch ms） */
  confirmedAt: number;
}

/** 探测建议（按优先级从高到低排列） */
export interface VerificationSuggestion {
  command: string;
  source: VerificationSource;
  /** 建议依据的可读说明（UI 直接展示，如 `AGENTS.md` 约定行） */
  detail: string;
}

/** 首次打开项目的探测结果 */
export interface VerificationSetup {
  /**
   * configured：已有人工覆盖，不再询问；
   * suggested：有建议命令，等待用户确认；
   * none：无法识别，只能由用户手工输入或交给模型自选。
   */
  status: 'configured' | 'suggested' | 'none';
  /** status 为 configured 时的落盘内容 */
  current?: VerificationConfig;
  /** 按优先级排列的建议；status 为 configured 时为空 */
  suggestions: VerificationSuggestion[];
  /** 探测时使用的工作区绝对路径（UI 提示用） */
  workspace: string;
}
