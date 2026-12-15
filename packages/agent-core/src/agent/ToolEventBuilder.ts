import type { AgentEvent, ToolCall, ToolResult } from '../types.js';

/**
 * 工具调用事件构建器
 *
 * 将 ToolCall 的标识字段（id/name/arguments）与事件类型组合，
 * 避免在 Agent 中重复书写相同结构。
 *
 * 使用方式：
 *   const builder = new ToolEventBuilder(toolCall);
 *   yield builder.confirm();
 *   yield builder.start();
 *   yield builder.result(toolResult);
 */
export class ToolEventBuilder {
  /**
   * @param destructive 工具是否为破坏性（由 ToolManager 的元数据判定）：
   *   一旦为真，确认与开始事件都带上标记，UI 才能提示「不可回滚」
   */
  constructor(
    private readonly toolCall: ToolCall,
    private readonly destructive = false,
  ) {}

  /** 高危工具确认请求事件 */
  confirm(): AgentEvent {
    return {
      type: 'tool_call_confirm',
      data: {
        toolCallId: this.toolCall.id,
        toolName: this.toolCall.name,
        arguments: this.toolCall.arguments,
        ...(this.destructive ? { destructive: true } : {}),
      },
    };
  }

  /** 工具执行开始事件 */
  start(): AgentEvent {
    return {
      type: 'tool_call_start',
      data: {
        toolCallId: this.toolCall.id,
        toolName: this.toolCall.name,
        arguments: this.toolCall.arguments,
        ...(this.destructive ? { destructive: true } : {}),
      },
    };
  }

  /** 工具执行完成事件 */
  result(toolResult: ToolResult): AgentEvent {
    return {
      type: 'tool_call_result',
      data: {
        toolCallId: this.toolCall.id,
        toolName: this.toolCall.name,
        result: toolResult,
      },
    };
  }
}
