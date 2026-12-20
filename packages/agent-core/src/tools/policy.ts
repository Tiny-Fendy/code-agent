/**
 * 工具权限策略端口（第九期）
 *
 * 内核只声明判定能力，规则来源与持久化由宿主提供（第九期：`permissions.json` 的工具名清单）。
 *
 * 语义：
 * - `allow`：跳过确认直接执行（仍需经过白名单可见性）；
 * - `ask`：按工具元数据走既有确认流程；
 * - `deny`：工具对模型不可见，执行前再次判定时直接拒绝。
 *
 * fail-closed：策略端口缺失视为 `ask`；端口抛异常或返回非法值按 `deny` 处理。
 */

import type { ToolCall } from '../types.js';

export type ToolPolicyDecision = 'allow' | 'ask' | 'deny';

/** 判定输入里的工具元数据投影（只含策略需要的字段） */
export interface ToolPolicyInput {
  name: string;
  readOnly: boolean;
  destructive: boolean;
  requiresConfirmation: boolean;
}

/** 策略端口：宿主实现，内核消费 */
export interface ToolPolicy {
  /**
   * 判定一次工具调用
   *
   * 构造工具列表时 `call` 缺省，只能按工具名判定；执行前会带 `call` 再判一次。
   */
  decide(tool: ToolPolicyInput, call?: ToolCall): ToolPolicyDecision;
}

/** 工具对象上策略需要的最小字段集合 */
export interface ToolMetadataLike {
  name: string;
  readOnly: boolean;
  destructive: boolean;
  requiresConfirmation: boolean;
}

/** 把工具对象投影为判定输入；工具不存在时按保守默认值（全部 false） */
export function toPolicyInput(tool: ToolMetadataLike | undefined, name: string): ToolPolicyInput {
  return {
    name,
    readOnly: tool?.readOnly ?? false,
    destructive: tool?.destructive ?? false,
    requiresConfirmation: tool?.requiresConfirmation ?? false,
  };
}

/** 安全判定：端口缺失 → ask；异常或非法返回 → deny */
export function decideToolPolicy(
  policy: ToolPolicy | undefined,
  tool: ToolPolicyInput,
  call?: ToolCall,
): ToolPolicyDecision {
  if (!policy) return 'ask';
  try {
    const decision = policy.decide(tool, call);
    return decision === 'allow' || decision === 'deny' ? decision : 'ask';
  } catch {
    return 'deny';
  }
}
