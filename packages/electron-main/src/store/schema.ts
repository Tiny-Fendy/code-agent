/**
 * v1 存储 schema
 *
 * 一次定全（v1 交付分期 Q2）：Run 预留 `verification` / `changeSet`，
 * outcome 预留蓝图 4.6 的九类错误字段，消息带稳定 id。
 * 后续期次只做加法；必须改结构时走 migration，不在落盘层另开一套。
 *
 * 版本号落在每个文件顶层（`version`），与业务字段平铺，便于整体替换与迁移。
 */

import type {
  ChangeSetRecord as CoreChangeSetRecord,
  ChatMessage,
  ErrorKind,
  RunOutcome,
  RunUsage,
  SessionMeta,
  SummaryRecord,
  ToolCall,
  TodoItem,
  VerificationRecord as CoreVerificationRecord,
} from '@code-agent/agent-core';

export const STORAGE_SCHEMA_VERSION = 1;

/** 所有落盘文件的公共外壳 */
export interface StoredDocument {
  version: number;
}

/** 蓝图 4.6 的九类错误；第四期开始产生，v1 schema 先留位 */
export type StoredErrorKind = ErrorKind;

/** 持久化消息：在 ChatMessage 基础上补稳定 id */
export interface StoredMessage {
  /** 轮次内稳定：`<runId>:m<序号>`，重写同一轮不会改变 */
  id: string;
  role: ChatMessage['role'];
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  /** 用户中断固化的部分输出（本地标记，不进入模型请求） */
  interrupted?: boolean;
}

/** 终局结果：RunOutcome 全量 + 错误分类预留字段 */
export interface StoredRunOutcome {
  status: RunOutcome['status'];
  steps?: number;
  summary?: string;
  message?: string;
  /** 以下四项 v1 不产生值，第四期填充 */
  kind?: StoredErrorKind;
  retryable?: boolean;
  attempts?: number;
  hint?: string;
}

/** 验证记录（第六期落盘；命令 + 退出码是"能验"的最小证据） */
export type VerificationRecord = CoreVerificationRecord;

/** 变更集（第七期落盘；快照目录 + 涉及文件） */
export type ChangeSetRecord = CoreChangeSetRecord;

/** Token 用量（模型返回时记录） */
export type StoredUsage = RunUsage;

/**
 * 落盘 Run
 *
 * 写前 header 只落 `runId/index/input/messages/startedAt`；
 * `outcome` / `endedAt` 缺失表示该轮未终局，加载时按 `interrupted` 收口。
 */
export interface StoredRun {
  runId: string;
  /** 轮次序号，从 1 开始 */
  index: number;
  input: string;
  messages: StoredMessage[];
  outcome?: StoredRunOutcome;
  /** 本期及以后固定记录，便于历史列表展示 */
  model?: string;
  usage?: StoredUsage;
  steps?: number;
  verification?: VerificationRecord;
  changeSet?: ChangeSetRecord;
  startedAt: number;
  endedAt?: number;
}

/** `sessions/<id>/runs/<runId>.json` */
export interface RunFile extends StoredDocument, StoredRun {}

/** `sessions/<id>/meta.json` */
export interface SessionMetaFile extends StoredDocument, SessionMeta {}

/** `sessions/<id>/summaries/<summaryId>.json` */
export interface SummaryFile extends StoredDocument, SummaryRecord {
  id: string;
}

/**
 * `sessions/<id>/todos.json`
 *
 * 会话级任务清单：全量快照，一次写入即覆盖。独立文件而不是塞进 meta——
 * 清单更新频率高于元信息，混在一起会让每次打勾都重写 meta。
 */
export interface TodosFile extends StoredDocument {
  todos: TodoItem[];
}

/**
 * ChatMessage → StoredMessage
 *
 * id 由 runId 与序号确定性生成：同一轮重复落盘得到相同 id，
 * 便于 L3 评测按 id 断言，也避免恢复后消息"换身份"。
 */
export function toStoredMessages(
  runId: string,
  messages: readonly ChatMessage[],
): StoredMessage[] {
  return messages.map((message, index) => ({
    ...message,
    id: `${runId}:m${index + 1}`,
  }));
}
