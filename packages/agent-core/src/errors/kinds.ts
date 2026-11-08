/**
 * LLM 错误词汇
 *
 * 放在 errors/ 而不是 agent/：provider 层负责翻译，agent 层负责重试决策，
 * 两边共享同一组分类，避免 llm → agent 的反向依赖。
 */

/**
 * LLM 失败的九类错误（蓝图 4.6）
 *
 * 由 provider 层翻译，Agent 层决定是否重试；v1 存储 schema 已按此留位。
 */
export type ErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'server'
  | 'network'
  | 'bad_request'
  | 'context_limit'
  | 'stream_broken'
  | 'invalid_output'
  | 'aborted';

/**
 * Provider 错误事件的负载
 *
 * `message` 保留人类可读原因（含分类前缀，便于日志诊断）；
 * 其余字段供 Agent 做重试决策与终局透传。
 */
export interface LLMErrorData {
  message: string;
  /** 未提供时由 Agent 归为 stream_broken */
  kind?: ErrorKind;
  /** provider 自身的可重试判断；Agent 有最终决定权 */
  retryable?: boolean;
  /** HTTP 状态码（http 类错误） */
  status?: number;
  /** 面向用户的处置建议 */
  hint?: string;
}
