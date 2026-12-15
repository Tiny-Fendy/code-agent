/**
 * 文件修订基线（第七期冲突检测）
 *
 * 记录「Agent 最近一次看到的文件状态」：写前比对 mtime / size，
 * 发现外部修改则拒绝覆盖，避免静默丢掉用户的同时改动。
 *
 * 基线只在两处更新：
 * - `read_file` 全量读取成功后；
 * - 本工具自身写入成功后。
 * 这样自身的连续编辑不会被误判为外部修改。
 */

import { promises as fs } from 'node:fs';

/** 单文件保留内容上限：超过只比对 mtime / size，不展示差异 */
const MAX_TRACKED_CHARS = 200_000;

/** 差异展示的每侧最大行数 */
const MAX_DIFF_LINES = 80;

interface Revision {
  mtimeMs: number;
  size: number;
  /** 读取时的内容（仅小文件保留） */
  content?: string;
}

export interface FileConflict {
  path: string;
  reason: 'modified' | 'deleted';
  /** Agent 读取时的内容（可能缺省） */
  baseline?: string;
  /** 冲突时的当前内容（可能缺省） */
  current?: string;
}

export class FileRevisionTracker {
  private readonly revisions = new Map<string, Revision>();

  /** 登记文件基线；`content` 缺省表示只记状态、不保留内容 */
  async record(absPath: string, content?: string): Promise<void> {
    const stat = await fs.stat(absPath).catch(() => null);
    if (!stat) return;
    this.revisions.set(absPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ...(content !== undefined && content.length <= MAX_TRACKED_CHARS ? { content } : {}),
    });
  }

  /** 写前检查；无基线视为无冲突（不干扰首次创建 / 未读取的覆盖） */
  async check(absPath: string): Promise<FileConflict | null> {
    const baseline = this.revisions.get(absPath);
    if (!baseline) return null;

    const stat = await fs.stat(absPath).catch(() => null);
    if (!stat) {
      return {
        path: absPath,
        reason: 'deleted',
        ...(baseline.content !== undefined ? { baseline: baseline.content } : {}),
      };
    }
    if (stat.mtimeMs === baseline.mtimeMs && stat.size === baseline.size) return null;

    const current = await fs.readFile(absPath, 'utf8').catch(() => undefined);
    return {
      path: absPath,
      reason: 'modified',
      ...(baseline.content !== undefined ? { baseline: baseline.content } : {}),
      ...(current !== undefined ? { current } : {}),
    };
  }
}

/** 冲突提示：附上「读取时 vs 当前」的行级差异 */
export function formatConflict(conflict: FileConflict): string {
  if (conflict.reason === 'deleted') {
    return '文件在 Agent 读取后已被删除，已中止写入以避免误建。请确认后重试。';
  }
  const head = '文件在 Agent 读取后已被外部修改，已中止写入以避免覆盖。请重新读取后再修改。';
  if (conflict.baseline === undefined || conflict.current === undefined) return head;
  return `${head}\n\n${renderTextDiff(conflict.baseline, conflict.current)}`;
}

/** 简易行级差异：裁掉公共前后缀，只展示变化段 */
export function renderTextDiff(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const removed = a.slice(start, endA + 1);
  const added = b.slice(start, endB + 1);
  const lines = [`@@ 行 ${start + 1} @@`];
  for (const line of removed.slice(0, MAX_DIFF_LINES)) lines.push(`- ${line}`);
  if (removed.length > MAX_DIFF_LINES) lines.push(`- …（其余 ${removed.length - MAX_DIFF_LINES} 行省略）`);
  for (const line of added.slice(0, MAX_DIFF_LINES)) lines.push(`+ ${line}`);
  if (added.length > MAX_DIFF_LINES) lines.push(`+ …（其余 ${added.length - MAX_DIFF_LINES} 行省略）`);
  return lines.join('\n');
}
