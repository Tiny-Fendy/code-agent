/**
 * userData 下的存储分区
 *
 * 全部落盘路径只在这里生成，禁止其它模块自行拼字符串。
 * 根目录可注入：测试与演练必须指向临时目录，不得读写真实 userData。
 *
 * 分区（v1）：
 *   <root>/config.json
 *   <root>/permissions.json
 *   <root>/preferences.json
 *   <root>/logs/app-YYYYMMDD.jsonl
 *   <root>/sessions/<sessionId>/meta.json
 *   <root>/sessions/<sessionId>/todos.json
 *   <root>/sessions/<sessionId>/runs/<runId>.json
 *   <root>/sessions/<sessionId>/runs/<runId>.trace.jsonl
 *   <root>/sessions/<sessionId>/summaries/<summaryId>.json
 *   <root>/sessions/<sessionId>/snapshots/
 */

import path from 'node:path';
import { InvalidPathSegmentError } from './errors.js';

/** 允许的路径片段：默认 ID 为 `s-<uuid>` / `t-<uuid>`，同时容纳测试用递增 ID */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;

function requireSegment(value: string, label: string): string {
  if (!SAFE_SEGMENT.test(value)) {
    throw new InvalidPathSegmentError(value, label);
  }
  return value;
}

export class StoragePaths {
  readonly root: string;

  constructor(root: string) {
    if (!root) throw new Error('StoragePaths 需要非空的根目录');
    this.root = path.resolve(root);
  }

  configFile(): string {
    return path.join(this.root, 'config.json');
  }

  permissionsFile(): string {
    return path.join(this.root, 'permissions.json');
  }

  preferencesFile(): string {
    return path.join(this.root, 'preferences.json');
  }

  logsDir(): string {
    return path.join(this.root, 'logs');
  }

  sessionsDir(): string {
    return path.join(this.root, 'sessions');
  }

  sessionDir(sessionId: string): string {
    return path.join(this.sessionsDir(), requireSegment(sessionId, '会话 ID'));
  }

  sessionMetaFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'meta.json');
  }

  /** 会话级任务清单（全量快照，独立于 meta 与 runs） */
  todosFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'todos.json');
  }

  runsDir(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'runs');
  }

  runFile(sessionId: string, runId: string): string {
    const name = requireSegment(runId, 'Run ID');
    return path.join(this.runsDir(sessionId), `${name}.json`);
  }

  /** 运行轨迹：一 Run 一文件，边跑边追加 */
  traceFile(sessionId: string, runId: string): string {
    const name = requireSegment(runId, 'Run ID');
    return path.join(this.runsDir(sessionId), `${name}.trace.jsonl`);
  }

  summariesDir(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'summaries');
  }

  summaryFile(sessionId: string, summaryId: string): string {
    const name = requireSegment(summaryId, '摘要 ID');
    return path.join(this.summariesDir(sessionId), `${name}.json`);
  }

  snapshotsDir(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'snapshots');
  }
}
