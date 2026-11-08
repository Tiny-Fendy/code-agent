/**
 * 工具契约
 *
 * 工具的调用描述、Schema、执行结果与执行上下文。
 * 依赖方向：tools → capabilities（仅注入能力），不反向依赖事件层。
 */

import type { Logger, UserInputCallback } from '../capabilities/index.js';

/** 工具调用描述：LLM 请求执行某个工具时的实参包 */
export interface ToolCall {
  id: string;
  name: string;
  /** 已解析的工具实参 */
  arguments: Record<string, any>;
}

/** 工具定义（用于传给 LLM 的 schema） */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>; // JSON Schema
}

/** 工具执行结果 */
export interface ToolResult {
  success: boolean;
  content: string;
  error?: string;
  /**
   * 执行因用户中断而收口（工具可能仍在后台运行，存在副作用风险）
   *
   * UI 应据此提示「可能已产生副作用」，不要展示为普通失败。
   */
  interrupted?: boolean;
}

/** 工具执行上下文（宿主环境提供给工具的能力） */
export interface ToolContext {
  projectPath: string;
  /** 本次工具调用的 id（由 Agent 注入，供交互类工具关联回答） */
  toolCallId?: string;
  /** 可选日志器，工具内诊断信息经此输出；缺省由 ToolManager 注入 NullLogger */
  logger?: Logger;
  /** 请求用户输入；未注入时工具应返回「不支持交互」错误 */
  requestUserInput?: UserInputCallback;
  /**
   * 本次 Agent 运行的取消信号（由 Agent 每个 run 注入）
   *
   * 工具在可阻塞点（如等待用户输入的 ask_user）应监听它做协作式中断；
   * 运行中的长任务（子进程、出网请求）暂不强制响应，属后续「长任务取消」议题。
   */
  signal?: AbortSignal;
}
