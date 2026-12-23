/**
 * 工具白名单生成器
 *
 * 按会话模式输出模型可见的工具名集合。`plan` 只保留 `readOnly` 工具，
 * 写工具（write_file / edit_file）与 run_command 在列表中不可见，
 * 而不是仅靠提示词约束。`build` 返回全部工具。
 *
 * 本模块是纯函数：只生成名单，不涉及 UI 模式开关，也不改变工具实例。
 * 判定依据是工具声明的 `readOnly` 元数据，不按工具名特判——
 * 新增工具只要正确声明元数据，就会自动被归入对应模式的名单。
 */

import type { Tool } from './base.js';

/**
 * 会话模式
 *
 * - `build`：可写模式，全部工具可用（缺省值）
 * - `plan`：只读规划模式，只保留只读工具
 */
export type AgentMode = 'plan' | 'build';

/** 缺省模式：新建会话、旧 meta 无 mode 字段时都按它处理 */
export const DEFAULT_AGENT_MODE: AgentMode = 'build';

/** 判断任意值是否为合法模式（宿主读盘后校验用） */
export function isAgentMode(value: unknown): value is AgentMode {
  return value === 'plan' || value === 'build';
}

/**
 * 生成指定模式下的工具白名单
 *
 * @param tools 当前已注册的工具
 * @param mode 会话模式
 * @returns 模型可见的工具名列表
 */
export function generateToolWhitelist(tools: readonly Tool[], mode: AgentMode): string[] {
  if (mode === 'build') {
    return tools.map((tool) => tool.name);
  }
  return tools.filter((tool) => tool.readOnly).map((tool) => tool.name);
}
