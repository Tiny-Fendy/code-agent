/**
 * 领域结果与状态词汇
 *
 * web 自有语义，不与传输协议（contracts）对齐：
 * - RunOutcome 比 SendResult 多 rpcFailed、少 completed/finished 区分
 * - ToolCallState 是 web 的展示状态机，上游没有对应概念
 * - ToolOutcome 是 ToolResult 的领域投影
 *
 * 本文件为叶子节点：不 import 仓内任何其他领域文件。
 */

/** 工具调用卡片的状态机 */
export type ToolCallState =
  | 'running' // 已开始执行
  | 'awaitingConfirm' // 等待用户确认（高危工具）
  | 'awaitingInput' // 等待用户回答（ask_user）
  | 'success' // 执行成功
  | 'failed' // 执行失败
  | 'denied'; // 用户拒绝执行

/** 工具执行结果（领域投影，只保留渲染需要的字段） */
export interface ToolOutcome {
  success: boolean;
  content: string;
  error?: string;
  /** 执行被用户中断：工具可能仍在后台运行，需提示副作用风险 */
  interrupted?: boolean;
}

/** LLM 失败的分类详情（贯通自内核 llmFailed） */
export interface LlmFailureDetails {
  /** 九分类中的一类 */
  errorKind?: string;
  /** 是否值得用户手动重试 */
  retryable?: boolean;
  /** 已自动尝试的总次数 */
  attempts?: number;
  /** 面向用户的处置建议 */
  hint?: string;
}

/**
 * 验证证据（领域投影）
 *
 * 保留命令与退出码即可支撑徽标文案；output 等细节不进领域。
 */
export interface VerificationEvidence {
  status: 'passed' | 'failed' | 'not_executed';
  command: string;
  exitCode: number | null;
}

/** 变更集证据（领域投影，只保留路径清单） */
export interface ChangeSetEvidence {
  snapshotId: string;
  files: string[];
}

/** 一轮终局附带的本轮证据（与错误正交） */
export interface RunEvidence {
  /**
   * 宿主侧本轮 id（`RunRecord.runId`）
   *
   * 前端 `beginRun` 的 id 只用于事件路由，不能作为差异 / 轨迹 / 回滚的索引；
   * 只有终局带回来的这个 id 才在主进程侧存在。
   */
  hostRunId?: string;
  /** 本轮验证记录；未执行验证命令时缺省 */
  verification?: VerificationEvidence;
  /** 本轮是否有文件改动（决定是否提示「未验证」） */
  filesChanged?: boolean;
  /** 本轮变更集；无成功写入或缺快照时缺省（决定是否提供「查看变更」入口） */
  changeSet?: ChangeSetEvidence;
}

/** 一轮对话的终局 */
export type RunOutcome = RunEvidence &
  (
    | { kind: 'done' }
    | ({ kind: 'llmFailed'; message: string } & LlmFailureDetails)
    | { kind: 'maxSteps' }
    | { kind: 'aborted' }
    | { kind: 'rpcFailed'; message: string; retryable?: boolean }
  );

/**
 * 会话当前所处的阶段（由聚合派生，不单独存储）
 *
 * - idle：无在途轮次（可发新消息 / 可重试）
 * - streaming：轮次进行中
 * - awaitingConfirm：轮次进行中且停在工具确认上
 * - awaitingInput：轮次进行中且停在 ask_user 回答上
 */
export type ConversationStatus = 'idle' | 'streaming' | 'awaitingConfirm' | 'awaitingInput';

/** 消息级错误（由终局派生，done 无错误） */
export interface RunError extends LlmFailureDetails {
  kind: 'llmFailed' | 'maxSteps' | 'rpcFailed' | 'aborted';
  /** 人类可读原因（aborted 无） */
  message?: string;
}

/** 终局 → 消息级错误；正常完成返回 null */
export function toRunError(outcome: RunOutcome): RunError | null {
  switch (outcome.kind) {
    case 'done':
      return null;
    case 'llmFailed':
      return {
        kind: 'llmFailed',
        message: outcome.message,
        errorKind: outcome.errorKind,
        retryable: outcome.retryable,
        attempts: outcome.attempts,
        hint: outcome.hint,
      };
    case 'rpcFailed':
      return { kind: 'rpcFailed', message: outcome.message, retryable: outcome.retryable };
    case 'maxSteps':
      return { kind: 'maxSteps' };
    case 'aborted':
      return { kind: 'aborted' };
  }
}
