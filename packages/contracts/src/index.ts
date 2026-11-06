/**
 * contracts 桶导出
 *
 * 分层约定（依赖方向严格单向）：
 *   capabilities（运行时能力，叶子）
 *     ← tools（工具契约）
 *     ← agent-events（Agent 执行事件）
 *     ← rpc（跨进程服务契约）
 *   app-config / file（可序列化数据，独立叶子）
 *
 * 本包只定义「跨包发布语言」，不含行为与不变量 —— 领域层在各消费包内。
 */

// 运行时能力（Logger / 用户输入回调）
export * from './capabilities/index.js';

// 工具契约（ToolCall / ToolDefinition / ToolResult / ToolContext）
export * from './tools/index.js';

// Agent 执行事件与终局结果
export * from './agent-events/events.js';

// 会话词汇（仅类型，行为在 agent-core）
export * from './session/index.js';

// 可序列化数据：配置 / 文件树
export * from './app-config/config.js';
export * from './file/node.js';

// RPC 服务契约（协议机制类型由 @code-agent/rpc 提供，此处不再 re-export）
export * from './rpc/contract.js';

// Constants
export * from './constants/index.js';
