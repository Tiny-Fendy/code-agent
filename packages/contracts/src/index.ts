/**
 * contracts 桶导出
 *
 * 依赖方向：`agent-core ← contracts ← 终端`。
 * 内核词汇（能力 / 工具 / 事件 / 会话 / AgentConfig）由 agent-core 定义，
 * 本包只做类型 re-export；本包自持的只有终端侧的持久化形状与 RPC 契约。
 *
 * 本包不含行为与不变量 —— 领域层在各消费包内。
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

// 验证路径（探测建议 / 已确认命令）
export * from './verification/index.js';

// 权限规则（工具名 allow / deny 清单）
export * from './permissions/index.js';

// 错误契约（错误码三层归属 + 跨进程 WireError）
export * from './errors/index.js';

// RPC 服务契约（协议机制类型由 @code-agent/rpc 提供，此处不再 re-export）
export * from './rpc/contract.js';

// Constants
export * from './constants/index.js';
