/**
 * Electron safeStorage 实现（macOS 上即 Keychain）
 *
 * - `isEncryptionAvailable()` 在 CI / 无钥匙串环境可能为 false；
 *   这里只如实上报，回退策略与提示由 ConfigServiceImpl 负责。
 * - 密文以 base64 字符串落盘，避免 JSON 中出现 Buffer 序列化形态。
 * - 本文件是唯一 import `safeStorage` 的位置；解析配置的代码不依赖 electron。
 */

import { safeStorage } from 'electron';
import type { SecretCodec } from './SecretCodec.js';

export class ElectronSecretCodec implements SecretCodec {
  isAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  encrypt(plain: string): string {
    return safeStorage.encryptString(plain).toString('base64');
  }

  decrypt(payload: string): string {
    return safeStorage.decryptString(Buffer.from(payload, 'base64'));
  }
}
