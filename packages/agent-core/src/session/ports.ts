/**
 * 会话内核的端口契约
 *
 * 内核零 IO、零 UI、零平台依赖：全部外部能力通过端口注入。
 * 各宿主的实现映射见 openspec/systems/session.md 第 6 节。
 */

import type {
  Logger,
  SessionId,
  SessionStatus,
  ToolCall,
  RunId,
  UserInputCallback,
} from '../types.js';
import type {
  LoadedSession,
  SessionMeta,
  SummaryRecord,
  RunHeader,
  RunRecord,
} from './types.js';
import type { RunTraceSink } from './trace.js';
import type { ToolPolicy } from '../tools/policy.js';
import type { AgentMode } from '../tools/toolProfiles.js';
import type { TodoItem } from '../tools/todo/types.js';

/** 时钟端口（可注入，便于测试与回放） */
export interface Clock {
  now(): number;
}

/** ID 生成端口（默认 UUID；测试可注入固定值） */
export interface IdFactory {
  nextSessionId(): SessionId;
  nextRunId(): RunId;
}

/** 工具确认请求：决议键由 sessionId + runId + toolCall.id 共同构成 */
export interface ToolConfirmRequest {
  sessionId: SessionId;
  runId: RunId;
  toolCall: ToolCall;
}

/** 会话持久化端口（本变更只提供内存实现，磁盘实现属 A 任务） */
export interface SessionStore {
  create(meta: SessionMeta): Promise<void>;
  /** 轮次开始时写 header（write-ahead） */
  appendRunHeader(sessionId: SessionId, header: RunHeader): Promise<void>;
  /** 终局后补全记录 */
  finalizeRun(sessionId: SessionId, record: RunRecord): Promise<void>;
  appendSummary(sessionId: SessionId, summary: SummaryRecord): Promise<void>;
  updateStatus(sessionId: SessionId, status: SessionStatus, updatedAt: number): Promise<void>;
  /** 更新会话模式（plan / build）；旧数据无该字段时读取按 build 处理 */
  updateMode(sessionId: SessionId, mode: AgentMode, updatedAt: number): Promise<void>;
  /**
   * 覆盖写会话级任务清单（全量替换，空数组表示清空）
   *
   * 清单是会话资产而非工作区产物：独立分区落盘，不与 Run / 消息混存。
   */
  saveTodos(sessionId: SessionId, todos: TodoItem[]): Promise<void>;
  /**
   * 加载会话
   *
   * 契约：只有 header、未终局的 Run 必须以 `interrupted` 终局返回（endedAt = startedAt，
   * messages 为空），由内核直接按"该轮未完成"重放。
   */
  load(sessionId: SessionId): Promise<LoadedSession>;
  /** 列出全部会话元信息，按 createdAt 升序 */
  list(): Promise<SessionMeta[]>;
}

/** 内核依赖的全部宿主能力 */
export interface SessionPorts {
  store: SessionStore;
  /** 写前快照；缺失时不做快照（内核无法回滚，但主流程不受影响） */
  snapshot?: SnapshotPort;
  /** 高危工具确认；缺失由内核按拒绝处理（fail closed） */
  confirm: (req: ToolConfirmRequest) => Promise<boolean>;
  /** ask_user 能力；未提供时沿用 Agent 的降级行为 */
  askUser?: UserInputCallback;
  /** 运行轨迹写入；缺失时不记录轨迹（主流程不受影响） */
  trace?: RunTraceSink;
  /** 工具权限策略；缺失时全部按工具元数据走确认（第九期） */
  toolPolicy?: ToolPolicy;
  logger: Logger;
  clock: Clock;
  ids: IdFactory;
}

/**
 * 写前快照端口（第七期）
 *
 * 内核只声明能力，落盘位置与保留策略由宿主决定：
 * - 写工具执行前，内核把「即将被改动的文件」交给宿主备份；
 * - 同一 Run 的备份归入同一 `snapshotId`（宿主直接用 runId）；
 * - 文件尚不存在（新建）也必须登记，回滚时据此删除。
 */
export interface SnapshotPort {
  /**
   * 为一轮 Run 建立快照容器，返回 `snapshotId`
   *
   * 同一 `(sessionId, runId)` 重复调用必须返回同一 id（幂等）。
   */
  begin(sessionId: SessionId, runId: RunId): Promise<string>;
  /**
   * 在文件被改动前备份当前内容
   *
   * 路径为工作区相对路径；同一 `snapshotId + path` 多次调用只保留首份，
   * 保证回滚点是「本轮开始前」而不是中间态。
   */
  capture(sessionId: SessionId, snapshotId: string, relativePath: string): Promise<void>;
}
