/**
 * 会话内核对外导出
 *
 * 宿主导入本入口即可获得：数据结构、端口契约、错误类型、ID 工厂与内存存储。
 */

export type {
  SessionId,
  RunId,
  SessionStatus,
  SessionScope,
  SessionInfo,
  ProjectMemory,
  RunOutcome,
  RunOutcomeDetails,
  RunUsage,
  VerificationRecord,
  ChangeSetRecord,
  SessionEvent,
  SessionMeta,
  RunHeader,
  RunRecord,
  SummaryRecord,
  RunEvidence,
  RunResult,
  LoadedSession,
} from './types.js';

export type {
  Clock,
  IdFactory,
  SessionPorts,
  SessionStore,
  SnapshotPort,
  ToolConfirmRequest,
} from './ports.js';

export { TraceProjector } from './trace.js';
export type { TraceEntry, RunTraceSink } from './trace.js';

export {
  SessionBusyError,
  SessionClosedError,
  SessionNotFoundError,
  SessionNotInitializedError,
} from './errors.js';

export { systemClock, defaultIdFactory, createSequentialIdFactory } from './ids.js';

export { InMemorySessionStore } from './stores/InMemorySessionStore.js';

export { Session } from './Session.js';
export type { SessionOptions, SessionLike } from './Session.js';
