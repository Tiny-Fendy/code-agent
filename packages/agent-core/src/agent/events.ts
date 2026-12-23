/**
 * Agent 执行事件契约（内核的过程词汇）
 *
 * 依赖方向：agent-events → tools / capabilities。
 * 本目录定义的是「过程协议」，不是 web 的领域语义 —— 消费方需要自行解释。
 */

import type { ToolCall, ToolResult } from '../tools/types.js';
import type { ToolPolicy } from '../tools/policy.js';
import type { AgentMode } from '../tools/toolProfiles.js';
import type { TodoItem } from '../tools/todo/types.js';
import type { Logger, UserInputCallback } from '../capabilities/index.js';
import type { ErrorKind } from '../errors/kinds.js';

export type { ErrorKind } from '../errors/kinds.js';

// 对话角色
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** 聊天消息（agent-core 的 LLM 消息模型） */
export interface ChatMessage {
  role: ChatRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  /**
   * 该消息由用户中断固化的部分输出
   *
   * 仅本地上下文与落盘使用，发送给模型前会被剥离（见 OpenAICompatible）。
   */
  interrupted?: boolean;
}

/**
 * Agent 事件（可辨识联合，流式输出）
 *
 * 可辨识联合的意义：UI 侧 `stream.on('text_delta', cb)` 时，
 * 回调参数 data 能获得精确类型提示，而不是 any。
 *
 * - text_delta:       文本增量（流式输出）
 * - tool_call_delta:  工具调用增量（流式输出，arguments 可能不完整）
 * - tool_call_start:  开始执行工具
 * - tool_call_confirm: 需要用户确认工具执行（保留）
 * - tool_call_result: 工具执行完成，返回结果
 * - message_complete: 一轮 LLM 响应完成
 * - context_compact:  上下文压缩完成（历史摘要替换）
 * - llm_retry:        LLM 调用失败，正在自动重试（UI 应丢弃已收到的部分输出）
 *
 * 注意：事件流只含过程数据。成功 / 失败 / 取消的结束语义不走事件，
 * 由生成器返回值 SendResult（RPC 场景下即流终局帧）承载。
 */
/**
 * LLM 相关事件的定位坐标
 *
 * - step：第几步思考（从 1 开始）
 * - attempt：本次请求是第几次尝试（从 1 开始，含首次）
 *
 * 轨迹投影与 UI 精确失效都依赖这两个坐标，避免跨步/跨重试串台。
 */
export interface LLMEventCoords {
  step: number;
  attempt: number;
}

export type AgentEventType =
  | 'text_delta'
  | 'tool_call_delta'
  | 'tool_call_start'
  | 'tool_call_confirm'
  | 'tool_call_result'
  | 'message_complete'
  | 'context_compact'
  | 'todo_updated'
  | 'llm_retry';

export type AgentEvent =
  | { type: 'text_delta'; data: { delta: string; step: number; attempt: number } }
  | {
      type: 'tool_call_delta';
      data: {
        toolCalls: Array<{ id: string; name: string; arguments: string }>;
        step: number;
        attempt: number;
      };
    }
  | {
      type: 'tool_call_start';
      data: {
        toolCallId: string;
        toolName: string;
        arguments: Record<string, any>;
        /** 工具声明为破坏性（如 run_command）：UI 据此提示「不可回滚」 */
        destructive?: boolean;
      };
    }
  | {
      type: 'tool_call_confirm';
      data: {
        toolCallId: string;
        toolName: string;
        arguments: Record<string, any>;
        /** 工具声明为破坏性：确认卡片据此标注「此操作无法通过回滚撤销」 */
        destructive?: boolean;
      };
    }
  | { type: 'tool_call_result'; data: { toolCallId: string; toolName: string; result: ToolResult } }
  | { type: 'message_complete'; data: { message: ChatMessage; step: number; attempt: number } }
  | { type: 'context_compact'; data: { before: number; after: number } }
  /**
   * 任务清单变化
   *
   * 由 Session 在 `todo_write` 成功执行后派生并发出（Agent 自身不产生），
   * `todos` 已是规范化后的完整清单，UI 直接整体替换渲染。
   */
  | { type: 'todo_updated'; data: { todos: TodoItem[] } }
  | {
      type: 'llm_retry';
      data: {
        kind: ErrorKind;
        /** 第几步思考 */
        step: number;
        /** 即将进行的第几次重试（从 1 开始） */
        attempt: number;
        /** 本次请求允许的最大重试次数 */
        maxAttempts: number;
        delayMs: number;
        message: string;
      };
    };

/**
 * Agent 任务终局结果（Agent.run 的生成器返回值）
 *
 * 穷尽五个退出点，全部字段为基础类型，可结构化克隆：
 * - completed: LLM 给出最终答案，正常完成；steps 为实际思考步数
 * - finished:  LLM 主动调用 finish 工具结束；summary 为任务总结
 * - llmFailed: LLM 调用失败（网络 / 鉴权 / 上游错误），message 为人类可读原因
 * - maxSteps:  达到最大思考步数，任务未完成
 * - aborted:   被中断（直接消费生成器的场景；RPC 场景下消费端 abort
 *              由协议层 end{aborted} 终局优先表达，见 RPC 设计 D 系列）
 */
export type SendResult =
  | { status: 'completed'; steps: number }
  | { status: 'finished'; steps: number; summary: string }
  | {
      status: 'llmFailed';
      message: string;
      /** 以下字段第四期开始产生；存在时必须完整往返，不得在加载时丢弃 */
      kind?: ErrorKind;
      retryable?: boolean;
      attempts?: number;
      hint?: string;
    }
  | { status: 'maxSteps'; steps: number }
  | { status: 'aborted' };

/**
 * 工具确认回调
 *
 * Agent 在执行高危工具（requiresConfirmation = true）前调用，
 * 宿主环境负责把确认请求转发给 UI 并等待用户决定。
 * 返回 true 放行执行，false 拒绝。
 */
export type ToolConfirmCallback = (toolCall: ToolCall) => Promise<boolean>;

/**
 * Agent 构造选项（第三参 options 对象，避免位置参数持续膨胀）
 *
 * - onConfirm：高危工具确认回调。安全默认：未注入时一律拒绝，绝不自动放行。
 * - onAskUser：用户输入回调，未注入时 ask_user 降级为错误观察
 * - logger：开发者诊断日志器，未注入时各环节落到 NullLogger（库静默原则）
 * - initialMessages：恢复用历史消息，在 system prompt 之后逐条注入
 * - onMessage：消息追加观察者（用于会话轮次记账）
 * - onSummary：上下文压缩完成观察者（用于摘要持久化）
 * - retry：重试退避的时钟与抖动源（测试注入；默认真实 sleep / Math.random）
 */
export interface AgentOptions {
  onConfirm?: ToolConfirmCallback;
  onAskUser?: UserInputCallback;
  logger?: Logger;
  initialMessages?: ChatMessage[];
  onMessage?: (message: ChatMessage) => void;
  onSummary?: (summary: string) => void;
  retry?: RetryHooks;
  /** 工具权限策略；缺省时全部按元数据走确认（第九期） */
  toolPolicy?: ToolPolicy;
  /** 会话模式；缺省为 build（第十期） */
  mode?: AgentMode;
}

/** 重试退避依赖（默认实现无需注入） */
export interface RetryHooks {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}
