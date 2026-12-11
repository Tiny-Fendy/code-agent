/**
 * 项目记忆读取（宿主职责）
 *
 * 内核不碰文件系统：这里读取工作区根目录 `AGENTS.md`，
 * 结果写入 `SessionScope.projectMemory`，由内核渲染进 system prompt。
 * 超长时不注入、也不截断，只带 `oversized` 标记由渲染侧提示用户精简。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectMemory } from '@code-agent/agent-core';

/** 注入上限（字符）：超过则跳过注入 */
export const PROJECT_MEMORY_MAX_CHARS = 4000;

/** 约定的项目记忆文件名 */
export const PROJECT_MEMORY_FILE = 'AGENTS.md';

/** 读取结果：文件缺失或内容为空时为 undefined */
export type ProjectMemoryReader = (
  workspace: string,
) => Promise<ProjectMemory | undefined>;

export const readProjectMemory: ProjectMemoryReader = async (workspace) => {
  let content: string;
  try {
    content = await readFile(path.join(workspace, PROJECT_MEMORY_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }

  if (!content.trim()) return undefined;
  if (content.length > PROJECT_MEMORY_MAX_CHARS) {
    return { sourcePath: PROJECT_MEMORY_FILE, oversized: true };
  }
  return { sourcePath: PROJECT_MEMORY_FILE, content };
};
