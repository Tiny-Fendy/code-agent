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

/** apiKey 在磁盘上的实际存储形态 */
export type ApiKeyStorage = 'encrypted' | 'plaintext' | 'unreadable';

/**
 * 配置存储状态（ConfigService.getStatus 的返回值）
 *
 * 供设置界面显式提示，不允许把降级做成静默行为：
 * - `encryptionAvailable === false`：当前环境无法加密，保存会回退明文；
 * - `apiKeyStorage === 'plaintext'`：磁盘上仍是明文（等待下次保存加密）；
 * - `apiKeyStorage === 'unreadable'`：密文存在但无法解密（环境变化或密文损坏），
 *   此时读到的 apiKey 为空，必须提示用户重新输入。
 */
export interface ConfigStatus {
  encryptionAvailable: boolean;
  apiKeyStorage: ApiKeyStorage;
  /** 面向用户的说明（降级原因、迁移失败、密文损坏等）；正常时缺省 */
  detail?: string;
}
