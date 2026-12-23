/**
 * agent-core 对外导出
 *
 * 核心学习目标：Agent 引擎、工具系统、LLM 接入、上下文管理
 *
 * 依赖方向：`agent-core ← contracts ← 终端`。本包自持全部内核词汇，
 * contracts 只做类型 re-export；agent-core 不依赖 contracts。
 *
 * 使用示例：
 *   import { Agent } from '@code-agent/agent-core';
 *
 *   const agent = new Agent(config, '/path/to/project');
 *   for await (const event of agent.run('列出项目结构')) {
 *     console.log(event);
 *   }
 */

// 内核词汇（供内部相对导入与 contracts re-export）
export type * from './types.js';

// Agent
export { Agent } from './agent/Agent.js';

// 会话内核（状态机 / Run 编排 / 端口契约，见 openspec/systems/session.md）
export {
  Session,
  SessionBusyError,
  SessionClosedError,
  SessionNotFoundError,
  SessionNotInitializedError,
  InMemorySessionStore,
  systemClock,
  defaultIdFactory,
  createSequentialIdFactory,
  TraceProjector,
} from './session/index.js';
export type {
  SessionOptions,
  SessionLike,
  SessionScope,
  ProjectMemory,
  SessionMeta,
  RunHeader,
  RunRecord,
  SummaryRecord,
  RunResult,
  LoadedSession,
  Clock,
  IdFactory,
  SessionPorts,
  SessionStore,
  SnapshotPort,
  ToolConfirmRequest,
  TraceEntry,
  RunTraceSink,
} from './session/index.js';

// 工具系统
export { ToolManager } from './tools/ToolManager.js';
export { BaseTool } from './tools/base.js';
export { generateToolWhitelist, DEFAULT_AGENT_MODE, isAgentMode } from './tools/toolProfiles.js';
export type { Tool } from './tools/base.js';
export type { AgentMode } from './tools/toolProfiles.js';
export { decideToolPolicy, toPolicyInput } from './tools/policy.js';
export type {
  ToolMetadataLike,
  ToolPolicy,
  ToolPolicyDecision,
  ToolPolicyInput,
} from './tools/policy.js';

// 文件工具
export {
  ListDirTool,
  ReadFileTool,
  SearchByRegexTool,
  WriteFileTool,
  EditFileTool,
} from './tools/file/index.js';

// Shell 工具
export { RunCommandTool } from './tools/shell/index.js';

// 任务清单（第十期：会话级清单 + todo_write 工具）
export { TodoWriteTool, normalizeTodos, parseTodoItems } from './tools/todo/index.js';
export type { TodoItem, TodoStatus } from './tools/todo/index.js';

// LLM
export { LLMProvider, LLMEventType } from './llm/LLMProvider.js';
export { OpenAICompatibleProvider } from './llm/OpenAICompatible.js';
export type { ChatCompletionParams, LLMEvent, LLMRequest } from './llm/LLMProvider.js';

// Mock LLM（开发态剧本驱动，见 openspec/changes/004-mock-provider）
export { MockProvider, setMockProvider, clearMockProvider, mockEnabled } from './llm/MockProvider.js';
export type { MockTurn, MockProviderOptions } from './llm/MockProvider.js';

// 上下文
export { ContextManager } from './context/ContextManager.js';

// 日志（开发者诊断通道，与 AgentEvent 严格分离）
export { ConsoleLogger, NullLogger } from './logging/index.js';
