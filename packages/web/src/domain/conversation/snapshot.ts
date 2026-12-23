/**
 * 对外只读快照（presentation 的唯一数据来源）
 *
 * 快照是领域聚合导出的不可变投影：结构扁平、无方法、无内部引用，
 * 组件只读快照、只调应用服务，不触碰实体。
 */

import type {
  ChangeSetEvidence,
  ConversationStatus,
  ToolCallState,
  ToolOutcome,
  RunError,
  VerificationEvidence,
} from './outcome';

export type PartKind = 'text' | 'toolCall';

/** 会话模式（领域自有词汇，与 contracts 结构一致；翻译在 application/intake） */
export type AgentMode = 'plan' | 'build';

/** 任务清单条目（全量替换语义） */
export interface TodoSnapshot {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface TextPartSnapshot {
  kind: 'text';
  text: string;
}

export interface ToolCallSnapshot {
  id: string;
  name: string;
  /** 归并后的参数文本：delta 增量拼接，start / confirm 事件以完整对象覆盖 */
  argumentsText: string;
  status: ToolCallState;
  result?: ToolOutcome;
  /** 工具声明为破坏性：确认卡片标注「此操作无法通过回滚撤销」 */
  destructive?: boolean;
}

export interface ToolCallPartSnapshot {
  kind: 'toolCall';
  toolCall: ToolCallSnapshot;
}

export type PartSnapshot = TextPartSnapshot | ToolCallPartSnapshot;

export interface MessageSnapshot {
  id: string;
  role: 'user' | 'assistant';
  parts: PartSnapshot[];
  /** 是否仍在流式输出中 */
  streaming: boolean;
  error?: RunError;
  /** 本轮验证证据（挂在本轮最后一条助手消息上） */
  verification?: VerificationEvidence;
  /** 本轮是否有文件改动（与终局一同挂载） */
  filesChanged?: boolean;
  /** 所属轮次 id（Run 详情入口） */
  runId?: string;
  /** 本轮变更集（决定是否显示「查看变更」入口） */
  changeSet?: ChangeSetEvidence;
}

export interface ConversationSnapshot {
  /** 全部消息，按 run 顺序展开（user 在前，其后为该轮各条 assistant） */
  messages: MessageSnapshot[];
  /** 当前挂起的工具确认 id（仅活动轮次内有效） */
  pendingConfirmId: string | null;
  /** 当前挂起的 ask_user 工具调用 id（仅活动轮次内有效） */
  pendingAskId: string | null;
  /** 会话阶段：idle / streaming / awaitingConfirm / awaitingInput */
  status: ConversationStatus;
  /** 项目记忆（AGENTS.md）超长，未注入本轮上下文 */
  projectMemoryOversized: boolean;
  /** 当前会话模式（plan 时写工具不可用） */
  mode: AgentMode;
  /** 会话级任务清单（空数组表示无清单） */
  todos: TodoSnapshot[];
}
