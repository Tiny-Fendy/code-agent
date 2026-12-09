/**
 * 悬空工具调用补齐
 *
 * 历史里可能残留「assistant 声明了 tool_calls，但没有对应 tool 消息」的缺口：
 * 中断发生在落盘前后、恢复只读推导、外部导入历史等。OpenAI 协议要求每个
 * tool_call 都有配对的 tool 消息，否则整个会话的后续请求都会被拒。
 *
 * 本函数是纯函数：返回新的消息数组与补齐清单，不修改入参。
 * 补齐只用于**请求副本**，存储中的真实历史保持不变。
 */

import type { ChatMessage } from './events.js';

export interface FilledToolCall {
  toolCallId: string;
  toolName: string;
}

export interface NormalizeResult {
  messages: ChatMessage[];
  filled: FilledToolCall[];
}

/** 补齐用的观察文案：明确告知模型工具未实际执行，避免误判 */
const FILLED_CONTENT = 'Error: 工具调用结果缺失，未实际执行（历史恢复时自动补齐）';

/**
 * 为悬空的 tool_calls 补齐 tool 消息
 *
 * 配对规则：assistant 之后连续的 tool 消息属于同一组；组内缺失的
 * toolCallId 立即补在该组末尾，保持 OpenAI 协议要求的相邻顺序。
 */
export function normalizeDanglingToolCalls(messages: readonly ChatMessage[]): NormalizeResult {
  const result: ChatMessage[] = [];
  const filled: FilledToolCall[] = [];

  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    result.push(message);
    index++;

    const toolCalls = message.role === 'assistant' ? message.toolCalls : undefined;
    if (!toolCalls || toolCalls.length === 0) {
      continue;
    }

    // 收集紧随其后的连续 tool 消息，记录已有配对
    const answered = new Set<string>();
    while (index < messages.length && messages[index].role === 'tool') {
      const toolMessage = messages[index];
      if (toolMessage.toolCallId) {
        answered.add(toolMessage.toolCallId);
      }
      result.push(toolMessage);
      index++;
    }

    for (const call of toolCalls) {
      if (answered.has(call.id)) {
        continue;
      }
      result.push({
        role: 'tool',
        content: FILLED_CONTENT,
        toolCallId: call.id,
        name: call.name,
      });
      filled.push({ toolCallId: call.id, toolName: call.name });
    }
  }

  return { messages: result, filled };
}
