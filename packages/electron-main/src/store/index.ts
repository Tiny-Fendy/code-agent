/**
 * 存储地基出口
 *
 * 只包含可独立测试的存储原语；会话接入（JsonSessionStore / 宿主切换）属后续任务。
 */

export {
  InvalidPathSegmentError,
  StoreCorruptError,
  StoreError,
  StoreReadError,
  StoreWriteError,
} from './errors.js';
export type { StoreErrorCode } from './errors.js';
export { JsonFileStore, nodeFileSystem } from './JsonFileStore.js';
export type {
  FileSystemLike,
  JsonFileStoreOptions,
  JsonReadResult,
  JsonWriteOptions,
} from './JsonFileStore.js';
export { ElectronSecretCodec } from './ElectronSecretCodec.js';
export type { SecretCodec } from './SecretCodec.js';
export {
  CONFIG_MIGRATIONS,
  CONFIG_SCHEMA_VERSION,
  configMigration0to1,
  isStoredApiKey,
  toConfigFile,
  toStoredApiKey,
} from './configSchema.js';
export type {
  ApiKeyScheme,
  ConfigApiV1,
  ConfigFileV1,
  StoredApiKey,
} from './configSchema.js';
export { JsonSessionStore } from './JsonSessionStore.js';
export type { JsonSessionStoreOptions } from './JsonSessionStore.js';
export {
  cleanupAllTraces,
  MAX_TRACE_ENTRIES,
  MAX_TRACE_RUNS,
  RunTraceWriter,
  WorkspaceRunTrace,
} from './trace.js';
export type {
  RunTraceReadInput,
  RunTraceReader,
  RunTraceWriterOptions,
  WorkspaceRunTraceOptions,
} from './trace.js';
export { Mutex } from './Mutex.js';
export { StoragePaths } from './StoragePaths.js';
export {
  STORAGE_SCHEMA_VERSION,
  toStoredMessages,
} from './schema.js';
export type {
  ChangeSetRecord,
  RunFile,
  SessionMetaFile,
  StoredDocument,
  StoredErrorKind,
  StoredMessage,
  StoredRun,
  StoredRunOutcome,
  StoredUsage,
  SummaryFile,
  VerificationRecord,
} from './schema.js';
export {
  DEFAULT_MIGRATIONS,
  MigrationError,
  baselineMigration,
  detectSchemaVersion,
  runMigrations,
} from './migrations.js';
export type { Migration, MigrationResult } from './migrations.js';
