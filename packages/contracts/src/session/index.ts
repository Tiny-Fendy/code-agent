/**
 * 会话契约（内核定义，本包仅 re-export）
 *
 * 依赖方向：contracts → agent-core。会话词汇（身份 / 状态 / scope / 事件）
 * 由内核定义，这里只提供给终端消费。
 */

import type { RunId, SessionId, SessionStatus, TraceEntry } from '@code-agent/agent-core';

export type {
  SessionId,
  RunId,
  SessionStatus,
  SessionScope,
  SessionInfo,
  AgentMode,
  TodoItem,
  TodoStatus,
  RunOutcome,
  SessionEvent,
  TraceEntry,
} from '@code-agent/agent-core';

/** 启动恢复失败的可观测信息（随历史列表一起返回，不单独开 RPC） */
export interface RecoveryFailure {
  /** 尝试恢复的会话；列表读取失败时为 null */
  sessionId: SessionId | null;
  message: string;
}

/** 历史列表条目（只含列表展示所需的非敏感字段） */
export interface SessionSummary {
  sessionId: SessionId;
  status: SessionStatus;
  workspace: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  /** 已开始的轮次数量（含未终局） */
  runCount: number;
}

/** 历史列表响应：恢复失败信息随列表一起送达渲染侧 */
export interface SessionListResult {
  sessions: SessionSummary[];
  /** 主进程当前会话 id；未初始化时为 null */
  activeSessionId: SessionId | null;
  recoveryFailure: RecoveryFailure | null;
}

/** 只读历史消息（工具调用与系统消息不进入基础历史视图） */
export interface TranscriptMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

/** 单个会话的只读流水 */
export interface SessionTranscript {
  sessionId: SessionId;
  status: SessionStatus;
  messages: TranscriptMessage[];
}

/** 单文件变更状态（第七期 Run 详情） */
export type FileDiffStatus = 'added' | 'modified' | 'deleted';

/** 单文件差异（路径相对工作区） */
export interface FileDiff {
  path: string;
  status: FileDiffStatus;
  /** 统一行级差异；二进制或过大时缺省 */
  diff?: string;
  /** 二进制文件，无法以文本展示 */
  binary?: boolean;
  /** 内容过大，差异被截断或缺省 */
  truncated?: boolean;
}

/** 一轮的变更差异（按 `changeSet.files` 顺序） */
export interface RunDiff {
  sessionId: SessionId;
  runId: RunId;
  files: FileDiff[];
}

/** 回滚单文件结果状态 */
export type RollbackFileStatus = 'restored' | 'deleted' | 'skipped';

/** 回滚单文件结果 */
export interface RollbackFileResult {
  path: string;
  status: RollbackFileStatus;
  /** 跳过原因（不在变更集 / 路径越界 / 写入失败） */
  message?: string;
}

/** 一轮的回滚结果 */
export interface RollbackResult {
  sessionId: SessionId;
  runId: RunId;
  files: RollbackFileResult[];
}

/**
 * 轨迹状态
 *
 * - complete：Run 已有终局记录或轨迹已写 `end`
 * - crashed：Run 无终局记录且轨迹无 `end`（进程崩溃现场，只读推导）
 * - missing：没有轨迹文件（旧 Run 或未开启轨迹）
 */
export type RunTraceStatus = 'complete' | 'crashed' | 'missing';

/** 单次 Run 的运行轨迹（只含结构元数据，不含正文与工具参数） */
export interface RunTrace {
  sessionId: SessionId;
  runId: RunId;
  status: RunTraceStatus;
  entries: TraceEntry[];
  /** 轨迹条数超过展示上限，仅返回尾部 */
  truncated?: boolean;
}
