/**
 * PermissionsService 实现：工具名 allow / deny 清单（userData/permissions.json）
 *
 * 落盘统一走 `JsonFileStore`：原子写（tmp + rename）、`.bak` 轮转与损坏恢复。
 * 启动时 `load()` 预载到内存缓存：Agent 构造与工具可见性判定都是同步的，
 * 需要同步读到规则，因此服务提供 `getCached()`，异步 `get()` 只面向 RPC。
 *
 * 失败口径（D-11.3）：读取或迁移失败回落空规则并告警，不阻断启动。
 * 空规则等价于「全部走确认」，是安全默认。
 */

import type {
  Logger,
  PermissionRules,
  PermissionToolInfo,
  PermissionsService,
} from '@code-agent/contracts';
import { JsonFileStore } from '../../store/JsonFileStore.js';
import { runMigrations } from '../../store/migrations.js';
import {
  PERMISSIONS_MIGRATIONS,
  PERMISSIONS_SCHEMA_VERSION,
  normalizeRules,
  toPermissionsFile,
} from '../../store/permissionsSchema.js';
import type { PermissionsFileV1 } from '../../store/permissionsSchema.js';
import type { StoragePaths } from '../../store/StoragePaths.js';

export interface PermissionsServiceImplOptions {
  paths: StoragePaths;
  /** 与其余存储消费者共享的文件存储；缺省使用真实文件系统 */
  store?: JsonFileStore;
  logger: Logger;
  /** 可配置工具清单来源；缺省返回空列表（宿主未装配工具管理器时） */
  toolCatalog?: () => PermissionToolInfo[];
}

const EMPTY_RULES: PermissionRules = { allow: [], deny: [] };

export class PermissionsServiceImpl implements PermissionsService {
  /** 服务注册名（契约 ServiceDef 显式声明，Router.registerAll 读取） */
  readonly serviceName = 'permissions' as const;

  private readonly paths: StoragePaths;
  private readonly store: JsonFileStore;
  private readonly logger: Logger;
  private readonly toolCatalog: () => PermissionToolInfo[];
  private cache: PermissionRules = { ...EMPTY_RULES };

  constructor(options: PermissionsServiceImplOptions) {
    this.paths = options.paths;
    this.store = options.store ?? new JsonFileStore();
    this.logger = options.logger;
    this.toolCatalog = options.toolCatalog ?? (() => []);
  }

  /** 启动时调用：从磁盘加载规则到缓存；任何失败都回落空规则 */
  async load(): Promise<void> {
    try {
      const read = await this.store.read<unknown>(this.paths.permissionsFile());
      if (!read) {
        this.cache = { ...EMPTY_RULES };
        return;
      }
      const migrated = runMigrations<PermissionsFileV1>(
        read.value,
        PERMISSIONS_MIGRATIONS,
        PERMISSIONS_SCHEMA_VERSION,
      );
      this.cache = normalizeRules(migrated.value);
    } catch (err) {
      this.logger.warn('权限规则读取失败，按空规则处理（全部走确认）', {
        error: err instanceof Error ? err.message : String(err),
      });
      this.cache = { ...EMPTY_RULES };
    }
  }

  async get(): Promise<PermissionRules> {
    return { allow: [...this.cache.allow], deny: [...this.cache.deny] };
  }

  async getTools(): Promise<PermissionToolInfo[]> {
    return this.toolCatalog();
  }

  async set(rules: PermissionRules): Promise<void> {
    const normalized = normalizeRules(rules);
    await this.persist(toPermissionsFile(normalized));
    this.cache = normalized;
    this.logger.info('权限规则已更新', {
      allow: normalized.allow.length,
      deny: normalized.deny.length,
    });
  }

  /** 同步读取缓存（Agent 构造、工具可见性判定用）；返回副本避免外部改写 */
  getCached(): PermissionRules {
    return { allow: [...this.cache.allow], deny: [...this.cache.deny] };
  }

  private async persist(doc: PermissionsFileV1): Promise<void> {
    const filePath = this.paths.permissionsFile();
    await this.store.write(`${filePath}.bak`, doc, { backup: false });
    await this.store.write(filePath, doc, { backup: false });
  }
}
