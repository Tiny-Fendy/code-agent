/**
 * 工具契约（内核定义，本包仅 re-export）
 *
 * 依赖方向：contracts → agent-core。
 */

export type {
  ToolCall,
  ToolDefinition,
  ToolResult,
  ToolContext,
} from '@code-agent/agent-core';
