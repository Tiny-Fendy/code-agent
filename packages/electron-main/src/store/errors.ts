/**
 * 存储层错误
 *
 * 目标：调用方按 `code` 区分「可恢复的缺失 / 损坏」与「真正的 IO 失败」，
 * 不依赖错误文案。损坏是显式错误，不允许静默吞掉。
 */

export type StoreErrorCode =
  | 'invalid_path_segment'
  | 'read_failed'
  | 'corrupt'
  | 'write_failed';

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = new.target.name;
  }
}

/** 会话 ID / Run ID 不允许包含路径分隔符或相对路径片段 */
export class InvalidPathSegmentError extends StoreError {
  readonly value: string;

  constructor(value: string, label: string) {
    super('invalid_path_segment', `${label}「${value}」不能用作路径片段`);
    this.value = value;
  }
}

/** 非「文件不存在」的读取失败（权限、目录被文件占用等） */
export class StoreReadError extends StoreError {
  readonly filePath: string;

  constructor(filePath: string, cause: unknown) {
    super('read_failed', `读取 ${filePath} 失败`, { cause });
    this.filePath = filePath;
  }
}

/**
 * 文件损坏且无法自动恢复
 *
 * - `backupMissing`：主文件损坏，且从未生成 `.bak`
 * - `backupError`：`.bak` 存在但同样不可解析
 */
export class StoreCorruptError extends StoreError {
  readonly filePath: string;
  readonly backupPath: string;
  readonly backupMissing: boolean;
  readonly backupError: unknown;

  constructor(
    filePath: string,
    reason: string,
    details: { cause?: unknown; backupError?: unknown; backupMissing?: boolean } = {},
  ) {
    super('corrupt', `${filePath} 损坏：${reason}`, { cause: details.cause });
    this.filePath = filePath;
    this.backupPath = `${filePath}.bak`;
    this.backupMissing = details.backupMissing ?? details.backupError === undefined;
    this.backupError = details.backupError;
  }
}

/** 写入 / 备份轮转 / 回滚过程中的失败 */
export class StoreWriteError extends StoreError {
  readonly filePath: string;
  readonly operation: 'serialize' | 'write' | 'backup' | 'restore';

  constructor(filePath: string, operation: StoreWriteError['operation'], cause: unknown) {
    super('write_failed', `${operation} 失败：${filePath}`, { cause });
    this.filePath = filePath;
    this.operation = operation;
  }
}
