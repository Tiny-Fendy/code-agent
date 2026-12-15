/**
 * 文件日志（观测线，第七期 7.8）
 *
 * - 落盘位置：`userData/logs/app-YYYYMMDD.jsonl`（按本地日期分文件）；
 * - 轮转：单文件超过上限切换分片 `app-YYYYMMDD-1.jsonl`；
 * - 保留：超过天数或总大小上限时删除最旧文件（默认 7 天 / 15MB）；
 * - 脱敏：敏感键名与形似密钥的文本一律替换，不记录工具参数与输出正文。
 *
 * Logger 接口是同步的（调用方不等待落盘），这里用同步追加换取实现简单；
 * 日志自身异常必须静默消化，绝不影响业务。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Logger, LogLevel } from '@code-agent/contracts';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** 单文件上限：约 5MB */
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** 保留天数 */
const DEFAULT_RETENTION_DAYS = 7;

/** 全部日志总大小上限：15MB */
const DEFAULT_MAX_TOTAL_BYTES = 15 * 1024 * 1024;

/** 单条上下文字符串上限，避免一行日志被超长文本撑爆 */
const MAX_STRING_CHARS = 2_000;

const SENSITIVE_KEY = /(api[-_]?key|token|secret|password|authorization|cookie)/i;

export interface JsonlLoggerOptions {
  dir: string;
  minLevel?: LogLevel;
  maxFileBytes?: number;
  retentionDays?: number;
  maxTotalBytes?: number;
  /** 时钟注入（测试用） */
  now?: () => number;
}

export class JsonlLogger implements Logger {
  private readonly dir: string;
  private readonly minLevel: LogLevel;
  private readonly maxFileBytes: number;
  private readonly retentionDays: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;

  /** 当前写入的分片状态；切换日期或分片时重置 */
  private day = '';
  private part = 0;
  private size = 0;

  constructor(options: JsonlLoggerOptions) {
    this.dir = options.dir;
    this.minLevel = options.minLevel ?? 'info';
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.now = options.now ?? Date.now;
    try {
      this.prune();
    } catch {
      // 启动清理失败不影响日志写入
    }
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.write('debug', message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.write('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.write('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.write('error', message, context);
  }

  private write(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    try {
      if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.minLevel]) return;

      const at = this.now();
      const line = `${JSON.stringify({
        time: new Date(at).toISOString(),
        level,
        message: redactText(message),
        ...(context === undefined ? {} : { context: redact(context) }),
      })}\n`;

      this.rotateIfNeeded(at, Buffer.byteLength(line));
      fs.appendFileSync(this.file(at), line, 'utf8');
      this.size += Buffer.byteLength(line);
    } catch {
      // 日志自身异常静默消化
    }
  }

  /** 切换日期 / 分片；日期变化时顺带执行保留清理 */
  private rotateIfNeeded(at: number, lineBytes: number): void {
    const day = dayKey(at);
    let changedDay = false;
    if (day !== this.day) {
      this.day = day;
      this.part = 0;
      this.size = sizeOrZero(this.file(at));
      changedDay = true;
    }

    if (this.size > 0 && this.size + lineBytes > this.maxFileBytes) {
      this.part += 1;
      this.size = sizeOrZero(this.file(at));
    }

    if (changedDay) this.prune();
  }

  private file(at: number): string {
    const suffix = this.part === 0 ? '' : `-${this.part}`;
    return path.join(this.dir, `app-${dayKey(at)}${suffix}.jsonl`);
  }

  /** 按天数与总大小清理历史日志；失败静默 */
  private prune(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const names = fs
        .readdirSync(this.dir)
        .filter((name) => /^app-\d{8}(-\d+)?\.jsonl$/.test(name));
      if (names.length === 0) return;

      const cutoff = this.now() - this.retentionDays * 24 * 60 * 60 * 1_000;
      const stats = names.map((name) => {
        const file = path.join(this.dir, name);
        const stat = fs.statSync(file);
        return { file, mtime: stat.mtimeMs, size: stat.size };
      });

      for (const item of stats) {
        if (item.mtime < cutoff) {
          fs.rmSync(item.file, { force: true });
          item.size = 0;
        }
      }

      const kept = stats.filter((item) => item.size > 0).sort((a, b) => a.mtime - b.mtime);
      let total = kept.reduce((sum, item) => sum + item.size, 0);
      for (const item of kept) {
        if (total <= this.maxTotalBytes) break;
        fs.rmSync(item.file, { force: true });
        total -= item.size;
      }
    } catch {
      // 清理失败不影响写入
    }
  }
}

/** 本地日期键 YYYYMMDD */
function dayKey(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function sizeOrZero(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** 文本脱敏：形似密钥的片段替换，避免日志成为泄密通道 */
function redactText(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
}

/** 递归脱敏：敏感键名整体替换，长字符串截断 */
function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth]';
  if (typeof value === 'string') {
    const masked = redactText(value);
    return masked.length > MAX_STRING_CHARS ? `${masked.slice(0, MAX_STRING_CHARS)}…` : masked;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : redact(item, depth + 1);
    }
    return result;
  }
  return value;
}
