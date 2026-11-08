/**
 * 密钥编解码端口
 *
 * 把 Electron `safeStorage` 等平台能力挡在配置服务之外：
 * - 生产装配 `ElectronSecretCodec`；
 * - 测试注入替身，不依赖钥匙串，也不让 electron 进入单测。
 *
 * 编解码均为同步调用（safeStorage 本身同步），便于 `load()` 一次性还原缓存。
 * 失败必须抛错：调用方据此把 API Key 标记为不可读，绝不把密文当明文。
 */
export interface SecretCodec {
  /** 当前环境是否可加密；false 时调用方回退明文并显式提示 */
  isAvailable(): boolean;
  /** 明文 → 可落盘字符串（safeStorage 实现为 base64 密文） */
  encrypt(plain: string): string;
  /** 可落盘字符串 → 明文；密文损坏或环境不可用时抛错 */
  decrypt(payload: string): string;
}
