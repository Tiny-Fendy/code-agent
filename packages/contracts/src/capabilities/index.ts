/**
 * 运行时能力契约（内核定义，本包仅 re-export）
 *
 * 依赖方向：contracts → agent-core。能力接口属于内核词汇，
 * 由 agent-core 定义，终端只需引用同一份定义。
 */

export type {
  LogLevel,
  Logger,
  UserInputOption,
  UserInputRequest,
  UserInputResponse,
  UserInputCallback,
} from '@code-agent/agent-core';
