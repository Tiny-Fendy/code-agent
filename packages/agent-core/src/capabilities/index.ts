/**
 * 运行时能力契约（非数据）
 *
 * 本目录只放宿主实现、跨包注入的「能力」——接口/函数类型，不含可序列化数据。
 * 依赖方向：本目录为叶子节点，不 import 仓内任何其他目录。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * 日志接口（面向开发者的诊断通道，与产品事件严格分离）
 *
 * 契约：实现方必须自行消化异常，任何情况下不得向调用方抛出。
 */
export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

// ---- 用户交互 ----

/**
 * 用户交互相关契约
 *
 * Agent 在执行中途需要用户决策时（ask_user 工具），
 * 通过宿主注入的回调把请求转发给 UI，并等待用户作答。
 */

/** 用户输入选项 */
export interface UserInputOption {
  /** 选项文本（回填的唯一标识） */
  label: string;
  /** 选项说明（UI 展示用，可选） */
  description?: string;
}

/** 一次用户输入请求 */
export interface UserInputRequest {
  /** 触发本次提问的工具调用 id（宿主据此把回答路由回对应调用） */
  toolCallId?: string;
  /** 问题（非空） */
  question: string;
  /** 选项；省略或空数组表示自由文本输入 */
  options?: UserInputOption[];
  /** 是否允许多选（仅 options 存在时有效，默认 false） */
  allowMultiple?: boolean;
}

/** 用户回答 */
export interface UserInputResponse {
  /** 选中的选项 label（有 options 时使用） */
  selected?: string[];
  /** 自由输入 / 自定义补充文本 */
  text?: string;
}

/**
 * 用户输入回调
 *
 * 宿主环境实现：把请求转发给 UI 并等待用户作答。
 * 超时与取消由宿主负责（超时可 resolve 空回答，工具据此返回错误观察）。
 */
export type UserInputCallback = (request: UserInputRequest) => Promise<UserInputResponse>;
