/**
 * 应用级偏好：`preferences.json`
 *
 * 与 `config.json` 的分界：
 * - `config.json` 是**连接与模型配置**（apiKey / baseUrl / model …），改动影响新一轮的模型调用；
 * - `preferences.json` 是**界面偏好**，不影响当前任何运行，只决定"下一次从哪里开始"。
 *
 * 目前只有一项 `defaultMode`：新建会话用哪种模式。
 * 模式本身仍是**会话状态**（落在 `meta.json`，可中途切换）；这里存的是"下次的初始值"，
 * 两者不是一回事——会话里切模式不会改写历史会话，只更新这里这一份偏好。
 */

import type { AgentMode } from '@code-agent/agent-core';
import { DEFAULT_AGENT_MODE, isAgentMode } from '@code-agent/agent-core';
import type { Logger } from '@code-agent/contracts';
import type { JsonFileStore } from './JsonFileStore.js';
import type { StoragePaths } from './StoragePaths.js';

/** 当前 schema 版本（新增偏好字段时递增并补 migration） */
export const PREFERENCES_SCHEMA_VERSION = 1;

/** 磁盘结构 v1 */
export interface PreferencesFileV1 {
  version: number;
  defaultMode: AgentMode;
}

/** 对外读到的偏好（已带默认值） */
export interface Preferences {
  defaultMode: AgentMode;
}

const DEFAULT_PREFERENCES: Preferences = { defaultMode: DEFAULT_AGENT_MODE };

export interface PreferencesStoreOptions {
  paths: StoragePaths;
  files: JsonFileStore;
  logger: Logger;
}

/**
 * 偏好存储：预载缓存 + 覆盖写
 *
 * 读取失败（文件损坏 / 版本不认识）一律回落默认值并告警：
 * 偏好只影响"新建会话的初始模式"，不值得因为一个坏文件阻断启动。
 */
export class PreferencesStore {
  private cached: Preferences = { ...DEFAULT_PREFERENCES };

  constructor(private readonly options: PreferencesStoreOptions) {}

  /** 启动时调用；失败不抛，回落默认值 */
  async load(): Promise<void> {
    try {
      const file = await this.options.files.read<PreferencesFileV1>(
        this.options.paths.preferencesFile(),
      );
      this.cached = normalize(file?.value);
    } catch (err) {
      this.cached = { ...DEFAULT_PREFERENCES };
      this.options.logger.warn('读取偏好失败，已回落默认值', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 同步读缓存（新建会话时调用，不能等待 IO） */
  getCached(): Preferences {
    return { ...this.cached };
  }

  /** 覆盖写默认模式；先改缓存再落盘，落盘失败只告警 */
  async setDefaultMode(mode: AgentMode): Promise<void> {
    if (this.cached.defaultMode === mode) return;
    this.cached = { defaultMode: mode };
    try {
      await this.options.files.write(this.options.paths.preferencesFile(), {
        version: PREFERENCES_SCHEMA_VERSION,
        defaultMode: mode,
      } satisfies PreferencesFileV1);
    } catch (err) {
      this.options.logger.warn('保存偏好失败，仅本次运行生效', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 把任意落盘内容归一为合法偏好：未知模式按默认值 */
function normalize(file: unknown): Preferences {
  if (!file || typeof file !== 'object') return { ...DEFAULT_PREFERENCES };
  const defaultMode = (file as { defaultMode?: unknown }).defaultMode;
  return isAgentMode(defaultMode) ? { defaultMode } : { ...DEFAULT_PREFERENCES };
}
