/**
 * 工具白名单生成器
 *
 * 按会话模式输出模型可见的工具名集合。`plan` 只保留 `readOnly` 工具，
 * 写工具（write_file / edit_file）与 run_command 在列表中不可见，
 * 而不是仅靠提示词约束。`build` 返回全部工具。
 *
 * 本模块是纯函数：只生成名单，不涉及 UI 模式开关，也不改变工具实例。
 */

import type { Tool } from './base.js';

/** 会话模式（v1 只用于生成白名单，模式开关由宿主决定） */
export type ToolMode = 'plan' | 'build';

/**
 * 生成指定模式下的工具白名单
 *
 * @param tools 当前已注册的工具
 * @param mode 会话模式
 * @returns 模型可见的工具名列表
 */
export function generateToolWhitelist(tools: readonly Tool[], mode: ToolMode): string[] {
  if (mode === 'build') {
    return tools.map((tool) => tool.name);
  }
  return tools.filter((tool) => tool.readOnly).map((tool) => tool.name);
}
