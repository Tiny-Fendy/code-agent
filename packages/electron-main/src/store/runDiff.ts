/**
 * 一轮变更差异（第七期）
 *
 * 以 `Run.changeSet` 为索引：写前快照作为「变更前」，工作区当前内容作为「变更后」。
 * 只读，不修改任何文件；只展示 `changeSet.files` 内的路径。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChangeSetRecord, Logger, RunId, SessionId } from '@code-agent/agent-core';
import type { FileDiff, RunDiff } from '@code-agent/contracts';
import type { StoragePaths } from './StoragePaths.js';

/** 单文件参与文本 diff 的上限，超出只标记 truncated */
const MAX_FILE_BYTES = 1_000_000;

/** LCS 每侧最大行数，防止 O(n²) 撑爆内存 */
const MAX_LINES = 1_200;

/** 输出差异的最大行数 */
const MAX_DIFF_LINES = 400;

/** hunk 上下文行数 */
const CONTEXT_LINES = 3;

export interface RunDiffInput {
  sessionId: SessionId;
  runId: RunId;
  changeSet: ChangeSetRecord;
}

export interface RunDiffReader {
  read(input: RunDiffInput): Promise<RunDiff>;
}

export interface WorkspaceRunDiffOptions {
  paths: StoragePaths;
  workspace: string;
  logger: Logger;
}

export class WorkspaceRunDiff implements RunDiffReader {
  constructor(private readonly options: WorkspaceRunDiffOptions) {}

  async read(input: RunDiffInput): Promise<RunDiff> {
    const snapshotDir = path.join(
      this.options.paths.snapshotsDir(input.sessionId),
      input.changeSet.snapshotId,
    );
    const files: FileDiff[] = [];
    for (const relativePath of input.changeSet.files) {
      files.push(await this.diffFile(snapshotDir, relativePath));
    }
    return { sessionId: input.sessionId, runId: input.runId, files };
  }

  private async diffFile(snapshotDir: string, relativePath: string): Promise<FileDiff> {
    const beforePath = resolveWithin(snapshotDir, relativePath);
    const afterPath = resolveWithin(this.options.workspace, relativePath);
    if (!beforePath || !afterPath) return { path: relativePath, status: 'modified', truncated: true };

    const before = await readText(beforePath);
    const after = await readText(afterPath);

    const status = before.exists ? (after.exists ? 'modified' : 'deleted') : 'added';
    if (!before.exists && !after.exists) return { path: relativePath, status, truncated: true };
    if (before.binary || after.binary) return { path: relativePath, status, binary: true };
    if (before.tooLarge || after.tooLarge) return { path: relativePath, status, truncated: true };

    const diff = unifiedDiff(before.text ?? '', after.text ?? '');
    return {
      path: relativePath,
      status,
      diff: diff.text,
      ...(diff.truncated ? { truncated: true } : {}),
    };
  }
}

interface TextFile {
  exists: boolean;
  text?: string;
  binary: boolean;
  tooLarge: boolean;
}

async function readText(file: string): Promise<TextFile> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) return { exists: false, binary: false, tooLarge: false };
  if (stat.size > MAX_FILE_BYTES) return { exists: true, binary: false, tooLarge: true };
  const buffer = await fs.readFile(file).catch(() => null);
  if (!buffer) return { exists: true, binary: false, tooLarge: true };
  if (buffer.includes(0)) return { exists: true, binary: true, tooLarge: false };
  return { exists: true, text: buffer.toString('utf8'), binary: false, tooLarge: false };
}

type OpType = '=' | '-' | '+';

interface Op {
  type: OpType;
  text: string;
}

/** 行级 LCS 差异，只输出变化处及少量上下文 */
export function unifiedDiff(before: string, after: string): { text: string; truncated: boolean } {
  let a = before.split('\n');
  let b = after.split('\n');
  let truncated = false;
  if (a.length > MAX_LINES) {
    a = a.slice(0, MAX_LINES);
    truncated = true;
  }
  if (b.length > MAX_LINES) {
    b = b.slice(0, MAX_LINES);
    truncated = true;
  }

  const ops = diffOps(a, b);
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, index) => {
    if (op.type === '=') return;
    const from = Math.max(0, index - CONTEXT_LINES);
    const to = Math.min(ops.length - 1, index + CONTEXT_LINES);
    for (let i = from; i <= to; i++) keep[i] = true;
  });

  const lines: string[] = [];
  let lastKept = -1;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) continue;
    if (lastKept >= 0 && i > lastKept + 1) lines.push('…');
    const op = ops[i]!;
    lines.push(op.type === '=' ? `  ${op.text}` : `${op.type} ${op.text}`);
    lastKept = i;
  }

  if (lines.length > MAX_DIFF_LINES) {
    lines.length = MAX_DIFF_LINES;
    lines.push('…（差异过长，已截断）');
    truncated = true;
  }
  return { text: lines.join('\n'), truncated };
}

function diffOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const lcs = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: '=', text: a[i]! });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      ops.push({ type: '-', text: a[i]! });
      i++;
    } else {
      ops.push({ type: '+', text: b[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ type: '-', text: a[i++]! });
  while (j < m) ops.push({ type: '+', text: b[j++]! });
  return ops;
}

/** 解析工作区内路径；越界或指向根目录返回 null */
function resolveWithin(root: string, relativePath: string): string | null {
  const base = path.resolve(root);
  const target = path.resolve(base, relativePath);
  if (target === base) return null;
  return target.startsWith(base + path.sep) ? target : null;
}
