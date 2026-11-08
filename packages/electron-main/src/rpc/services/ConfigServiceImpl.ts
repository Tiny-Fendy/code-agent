/**
 * ConfigService 实现：JSON 文件持久化（userData/config.json）
 *
 * 落盘统一走 `JsonFileStore`：原子写（tmp + rename）、`.bak` 轮转与损坏恢复。
 * API Key 落盘前经 `SecretCodec` 加密（生产为 Electron safeStorage）：
 * - 加密可用：`{ scheme: 'safeStorage', value: '<base64 密文>' }`
 * - 加密不可用：回退 `{ scheme: 'plain', value: '<明文>' }`，并通过 `getStatus()`
 *   显式告知设置页，不静默降级；
 * - 密文无法解密：apiKey 置空、状态标 `unreadable`，绝不把密文当明文使用。
 *
 * 启动时 `load()` 预载到内存缓存：ChatService.send 是同步签名，
 * 需要同步拿到配置来 new Agent（Agent 构造也是同步的）。
 */

import {
  DEFAULT_CONFIG,
  type ApiKeyStorage,
  type AppConfig,
  type ConfigService,
  type ConfigStatus,
  type TestConnResult,
} from '@code-agent/contracts';
import {
  CONFIG_MIGRATIONS,
  CONFIG_SCHEMA_VERSION,
  isStoredApiKey,
  toConfigFile,
  toStoredApiKey,
} from '../../store/configSchema.js';
import type { ConfigFileV1 } from '../../store/configSchema.js';
import { JsonFileStore } from '../../store/JsonFileStore.js';
import type { SecretCodec } from '../../store/SecretCodec.js';
import { runMigrations } from '../../store/migrations.js';
import type { MigrationResult } from '../../store/migrations.js';
import type { StoragePaths } from '../../store/StoragePaths.js';

export interface ConfigServiceImplOptions {
  paths: StoragePaths;
  /** 与其余存储消费者共享的文件存储；缺省使用真实文件系统 */
  store?: JsonFileStore;
  /** 密钥编解码；缺省视为加密不可用（测试或非 Electron 环境） */
  codec?: SecretCodec;
}

export class ConfigServiceImpl implements ConfigService {
  /** 服务注册名（契约 ServiceDef 显式声明，Router.registerAll 读取） */
  readonly serviceName = 'config' as const;

  private readonly paths: StoragePaths;
  private readonly store: JsonFileStore;
  private readonly codec: SecretCodec | null;
  private cache: AppConfig = structuredClone(DEFAULT_CONFIG);
  private status: ConfigStatus;

  constructor(options: ConfigServiceImplOptions) {
    this.paths = options.paths;
    this.store = options.store ?? new JsonFileStore();
    this.codec = options.codec ?? null;
    this.status = {
      encryptionAvailable: this.isEncryptionAvailable(),
      apiKeyStorage: 'plaintext',
    };
  }

  /**
   * 启动时调用：从磁盘加载配置到缓存
   *
   * 读取失败（主文件与备份均损坏）保持既有行为——回落默认配置且不阻断启动，
   * 但状态标为 `unreadable` 并带说明，避免界面误以为配置正常。
   */
  async load(): Promise<void> {
    let read: Awaited<ReturnType<JsonFileStore['read']>>;
    try {
      read = await this.store.read<unknown>(this.paths.configFile());
    } catch (err) {
      this.cache = structuredClone(DEFAULT_CONFIG);
      this.status = {
        encryptionAvailable: this.isEncryptionAvailable(),
        apiKeyStorage: 'unreadable',
        detail: `配置文件无法读取：${errorMessage(err)}`,
      };
      return;
    }

    if (!read) {
      this.cache = structuredClone(DEFAULT_CONFIG);
      this.status = {
        encryptionAvailable: this.isEncryptionAvailable(),
        apiKeyStorage: 'plaintext',
      };
      return;
    }

    let migrated: MigrationResult<ConfigFileV1>;
    try {
      migrated = runMigrations<ConfigFileV1>(
        read.value,
        CONFIG_MIGRATIONS,
        CONFIG_SCHEMA_VERSION,
      );
    } catch (err) {
      this.cache = structuredClone(DEFAULT_CONFIG);
      this.status = {
        encryptionAvailable: this.isEncryptionAvailable(),
        apiKeyStorage: 'unreadable',
        detail: `配置结构无法迁移：${errorMessage(err)}`,
      };
      return;
    }

    const decoded = this.decode(migrated.value);
    this.cache = decoded.config;
    this.status = decoded.status;

    // 密文不可读时不改写磁盘：保留原密文，等待环境恢复或用户重新填写
    if (decoded.status.apiKeyStorage === 'unreadable') return;

    // 旧明文配置就地接管：能加密时立即改写为主文件 + .bak 的密文，
    // 不要求用户重填；失败不阻断启动，但状态保持 plaintext 并带说明。
    const encryptionAvailable = this.status.encryptionAvailable;
    const shouldEncrypt =
      decoded.status.apiKeyStorage === 'plaintext' &&
      encryptionAvailable &&
      this.cache.api.apiKey !== '';
    const needsVersionRewrite = migrated.fromVersion < CONFIG_SCHEMA_VERSION;
    if (!shouldEncrypt && !needsVersionRewrite) return;

    try {
      const doc = this.encode(this.cache, encryptionAvailable);
      await this.persist(doc);
      this.status = {
        encryptionAvailable,
        apiKeyStorage: doc.api.apiKey.scheme === 'safeStorage' ? 'encrypted' : 'plaintext',
      };
    } catch (err) {
      this.status = {
        encryptionAvailable,
        apiKeyStorage: 'plaintext',
        detail: `旧配置已读取，但就地改写失败：${errorMessage(err)}`,
      };
    }
  }

  /** 同步读缓存（供 ChatService 创建 Agent 用，非契约方法） */
  getCached(): AppConfig {
    return this.cache;
  }

  async get(): Promise<AppConfig> {
    return structuredClone(this.cache);
  }

  async getStatus(): Promise<ConfigStatus> {
    return structuredClone(this.status);
  }

  /**
   * 保存配置
   *
   * 先成功落盘再更新缓存：写失败时缓存保持旧值，避免内存与磁盘悄悄分叉。
   * 加密可用但加密抛错时直接失败，不回退明文（回退只发生在环境本身不可用）。
   */
  async set(config: AppConfig): Promise<void> {
    const merged = mergeWithDefaults(config);
    const encryptionAvailable = this.isEncryptionAvailable();
    const doc = this.encode(merged, encryptionAvailable);

    await this.persist(doc);

    this.cache = merged;
    this.status = {
      encryptionAvailable,
      apiKeyStorage: doc.api.apiKey.scheme === 'safeStorage' ? 'encrypted' : 'plaintext',
    };
  }

  /** 用 GET {baseUrl}/models 探活，5s 超时 */
  async testConnection(): Promise<TestConnResult> {
    const { baseUrl, apiKey } = this.cache.api;
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private isEncryptionAvailable(): boolean {
    if (!this.codec) return false;
    try {
      return this.codec.isAvailable();
    } catch {
      return false;
    }
  }

  /** v1 文档 → 运行时配置 + 存储状态（解密失败不猜测，apiKey 置空） */
  private decode(doc: ConfigFileV1): { config: AppConfig; status: ConfigStatus } {
    const encryptionAvailable = this.isEncryptionAvailable();
    const stored = doc.api?.apiKey;
    let apiKey = '';
    let apiKeyStorage: ApiKeyStorage = 'plaintext';
    let detail: string | undefined;

    if (!isStoredApiKey(stored)) {
      apiKeyStorage = 'unreadable';
      detail = '配置中的 API Key 结构非法，请重新输入。';
    } else if (stored.scheme === 'safeStorage') {
      if (!this.codec || !encryptionAvailable) {
        apiKeyStorage = 'unreadable';
        detail = '当前环境无法使用安全存储，已保存的 API Key 无法解密，请重新输入。';
      } else {
        try {
          apiKey = this.codec.decrypt(stored.value);
          apiKeyStorage = 'encrypted';
        } catch {
          apiKeyStorage = 'unreadable';
          detail = '已保存的 API Key 密文无法解密（可能已损坏或系统密钥环变化），请重新输入。';
        }
      }
    } else {
      apiKey = stored.value;
      apiKeyStorage = 'plaintext';
    }

    const config = mergeWithDefaults({ api: { ...(doc.api ?? {}), apiKey } });
    return {
      config,
      status: {
        encryptionAvailable,
        apiKeyStorage,
        ...(detail ? { detail } : {}),
      },
    };
  }

  /** 运行时配置 → v1 文档；空 Key 不加密（没有值得保护的内容） */
  private encode(config: AppConfig, encryptionAvailable: boolean): ConfigFileV1 {
    const plain = config.api.apiKey;
    const scheme =
      encryptionAvailable && plain !== '' && this.codec ? 'safeStorage' : 'plain';
    const apiKey = toStoredApiKey(plain, scheme, (value) => {
      if (!this.codec) throw new Error('未配置安全存储编解码器');
      return this.codec.encrypt(value);
    });
    return toConfigFile(config, apiKey);
  }

  /**
   * 写主文件与 `.bak`
   *
   * 顺序为先备份后主文件，且两边都关闭自动轮转：
   * 避免旧明文配置被轮转成 `config.json.bak` 后继续留在磁盘上。
   */
  private async persist(doc: ConfigFileV1): Promise<void> {
    const filePath = this.paths.configFile();
    await this.store.write(`${filePath}.bak`, doc, { backup: false });
    await this.store.write(filePath, doc, { backup: false });
  }
}

/** 以默认配置为底合并（磁盘配置可能缺字段） */
function mergeWithDefaults(stored: Partial<AppConfig> | AppConfig): AppConfig {
  return {
    api: {
      ...DEFAULT_CONFIG.api,
      ...(stored.api ?? {}),
    },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
