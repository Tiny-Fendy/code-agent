/**
 * 会话内核类型
 *
 * 内核自持全部会话词汇（身份 / 状态 / scope / 事件 / 终局），
 * `@code-agent/contracts` 只做 re-export 供终端消费。
 * 这里同时放内核与存储端口之间的数据结构（不参与 RPC 传输，可直接演化）。
 */

import type {
  AgentEvent,
  ChatMessage,
  ErrorKind,
  SendResult,
} from '../agent/events.js';
import type { AgentMode } from '../tools/toolProfiles.js';
import type { TodoItem } from '../tools/todo/types.js';

/** 会话唯一标识（跨宿主稳定） */
export type SessionId = string;

/** 单轮往返的唯一标识 */
export type RunId = string;

/**
 * 会话状态
 *
 * - idle：空闲，可开始新一轮
 * - running：Run 执行中
 * - awaiting_confirm：等待高危工具确认
 * - aborting：正在中止当前 Run
 * - closed：终态，只读
 */
export type SessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_confirm'
  | 'aborting'
  | 'closed';

/**
 * 项目记忆（宿主读取工作区记忆文件后写入）
 *
 * 内核不碰文件系统：内容只用于 system prompt 组装，不进入对话历史。
 * 超长时不注入、也不静默截断，由 `oversized` 告知渲染侧提示用户精简。
 */
export interface ProjectMemory {
  /** 来源文件的工作区相对路径（当前固定为 `AGENTS.md`） */
  sourcePath: string;
  /** 注入用内容；超长未注入时缺省 */
  content?: string;
  /** 内容超过注入上限，未进入 system prompt */
  oversized?: boolean;
}

/**
 * 会话创建时固定的作用域
 *
 * 创建后不可变：配置或工作区变更不作用于已有会话。
 * `configSnapshot` 不得包含 apiKey 等凭据（宿主负责脱敏）。
 */
export interface SessionScope {
  /** 工作区绝对路径 */
  workspace: string;
  /** 创建时的配置快照（模型等非敏感字段） */
  configSnapshot: Record<string, unknown>;
  /** 项目记忆：创建会话时读入一次，之后不重读 */
  projectMemory?: ProjectMemory;
  /**
   * 用户确认过的验证命令（宿主读 `.agent/verification.json` 写入）
   *
   * 内核只用它做「本轮是否执行了验证命令」的精确匹配，不执行、不校验命令本身。
   */
  verificationCommand?: string;
}

/** 会话对外信息（RPC `chat.getSession` 返回值） */
export interface SessionInfo {
  sessionId: SessionId;
  status: SessionStatus;
  scope: SessionScope;
  /** 当前模式（plan / build），由会话状态决定，可中途切换 */
  mode: AgentMode;
  /** 会话级任务清单（无清单时为空数组） */
  todos: TodoItem[];
}

/**
 * 终局附带的错误分类字段（蓝图 4.6）
 *
 * v1 的落盘 schema 已预留；第四期开始产生。加载时必须原样带回，
 * 不能因为当前分支不常用就丢弃。
 */
export interface RunOutcomeDetails {
  kind?: ErrorKind;
  retryable?: boolean;
  attempts?: number;
  hint?: string;
}

/**
 * Run 终局结果
 *
 * 在 SendResult 基础上补充两种与引擎无关的终局：
 * - failed：内核侧异常（非 LLM 错误）
 * - interrupted：进程崩溃后恢复时发现的未完成轮次
 *
 * 错误分类字段对所有终局都可携带，保证磁盘上已有的值在加载时不丢失。
 */
export type RunOutcome =
  | (SendResult & RunOutcomeDetails)
  | ({ status: 'failed'; message: string } & RunOutcomeDetails)
  | ({ status: 'interrupted' } & RunOutcomeDetails);

/**
 * 会话事件：Agent 过程事件 + 会话/轮次归属
 *
 * 由 Session 在事件出口处附加，Agent 本身不感知会话。
 */
export type SessionEvent = AgentEvent & {
  sessionId: SessionId;
  runId: RunId;
};

/** 会话元信息（持久化 `meta` 的运行时形状） */
export interface SessionMeta {
  id: SessionId;
  scope: SessionScope;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  /** 已开始的 Run 数量（header 落盘即计数，含未终局） */
  runCount: number;
  /**
   * 会话模式（第十期）
   *
   * 不放进 scope：scope 语义是「创建后不可变」，而模式要能中途切换。
   * 可选字段：旧数据没有它，读入时按 build 处理（不升 schema 版本）。
   */
  mode?: AgentMode;
}

/** Run 开始时的写前记录（write-ahead） */
export interface RunHeader {
  runId: RunId;
  /** 轮次序号，从 1 开始单调递增 */
  index: number;
  /** 本轮用户输入 */
  input: string;
  startedAt: number;
}

/** Token 用量（模型返回时记录） */
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
}

/** 验证记录（第六期落盘；命令 + 退出码是“能验”的最小证据） */
export interface VerificationRecord {
  status: 'passed' | 'failed' | 'not_executed';
  command: string;
  exitCode: number | null;
  verifiedAt: number;
  /** 截断后的输出片段 */
  output?: string;
}

/** 变更集（第七期落盘；快照目录 + 涉及文件） */
export interface ChangeSetRecord {
  snapshotId: string;
  files: string[];
}

/** Run 的完整记录（终局后补全） */
export interface RunRecord extends RunHeader {
  endedAt: number;
  outcome: RunOutcome;
  /** 本轮新增的消息（不含恢复注入与压缩替换） */
  messages: ChatMessage[];
  /** 以下字段存在时必须完整落盘并在加载时原样带回 */
  model?: string;
  usage?: RunUsage;
  steps?: number;
  verification?: VerificationRecord;
  changeSet?: ChangeSetRecord;
}

/**
 * 上下文压缩摘要
 *
 * `coveredBeforeTurnIndex` 表示该摘要覆盖 "index 小于该值" 的全部内容；
 * 恢复时从该轮开始重放流水，宁可少量重复也不丢失。
 */
export interface SummaryRecord {
  coveredBeforeTurnIndex: number;
  text: string;
  createdAt: number;
}

/**
 * 终局附带的本轮证据（与 LLM 状态正交，6.5 UI 展示用）
 *
 * - verification：本轮是否执行了验证命令及结果；未命中时缺省
 * - filesChanged：本轮是否有文件改动；UI 据此决定是否提示「未验证」
 */
export interface RunEvidence {
  verification?: VerificationRecord;
  filesChanged?: boolean;
  /** 本轮变更集（存在快照端口且确有成功写入时记录） */
  changeSet?: ChangeSetRecord;
}

/** 一轮的终局结果（`startRun` 事件流的生成器返回值） */
export interface RunResult extends RunEvidence {
  runId: RunId;
  outcome: RunOutcome;
}

/** 存储加载结果；`runs` 按 index 升序，`summaries` 按 createdAt 升序 */
export interface LoadedSession {
  meta: SessionMeta;
  runs: RunRecord[];
  summaries: SummaryRecord[];
  /** 会话级任务清单（缺失视为空） */
  todos?: TodoItem[];
}
