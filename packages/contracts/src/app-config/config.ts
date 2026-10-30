/**
 * 应用与 Agent 配置（可序列化数据）
 *
 * 依赖方向：本目录为叶子节点，不 import 仓内任何其他目录。
 */

// 对话配置（agent-core 消费）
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

/** 应用级配置（跨进程持久化形状） */
export interface AppConfig {
  api: {
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    maxTokens: number;
  };
}

/** 连接测试结果（ConfigService.testConnection 的返回值） */
export interface TestConnResult {
  ok: boolean;
  error?: string;
}
