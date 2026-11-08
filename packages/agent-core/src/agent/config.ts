/**
 * Agent 配置（可序列化数据）
 */

/** 对话配置（agent-core 消费） */
export interface AgentConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  maxSteps?: number;
  systemPrompt?: string;
  /** 上下文窗口预算（token），超过 80% 触发摘要压缩；默认 8000 */
  contextTokens?: number;
}
