/**
 * 应用配置（可序列化数据）
 *
 * `AgentConfig` 属于内核词汇，由 agent-core 定义后 re-export；
 * 应用级配置与连接测试结果是终端侧的持久化形状，留在本包。
 */

export type { AgentConfig } from '@code-agent/agent-core';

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
