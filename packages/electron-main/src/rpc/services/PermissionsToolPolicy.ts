/**
 * ToolPolicy 的宿主实现：把 `permissions.json` 的工具名清单翻译成内核判定
 *
 * 规则优先级（与 `normalizeRules` 一致）：`deny > allow > ask`。
 * 每次判定都读当前缓存，因此设置页保存后，确认/拒绝判定立即生效；
 * 工具可见性由 Agent 构造时调用一次，属于会话级快照。
 */

import type { PermissionRules } from '@code-agent/contracts';
import type { ToolPolicy, ToolPolicyDecision, ToolPolicyInput } from '@code-agent/agent-core';

export class PermissionsToolPolicy implements ToolPolicy {
  /**
   * @param readRules 同步读取当前规则（通常传 `PermissionsServiceImpl.getCached`）
   */
  constructor(private readonly readRules: () => PermissionRules) {}

  decide(tool: ToolPolicyInput): ToolPolicyDecision {
    const { allow, deny } = this.readRules();
    if (deny.includes(tool.name)) return 'deny';
    if (allow.includes(tool.name)) return 'allow';
    return 'ask';
  }
}
