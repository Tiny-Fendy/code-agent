/**
 * 权限规则（可序列化数据）
 *
 * 只按**工具名**匹配，不做参数级规则：
 * - `deny` 优先于 `allow`；两者都未命中时按「逐次确认」处理；
 * - `finish` / `ask_user` 属于控制流工具，宿主不允许写入 deny（见第九期 change D-11.7）。
 */

export interface PermissionRules {
  /** 命中后跳过确认直接执行 */
  allow: string[];
  /** 命中后工具对模型不可见，且执行前再次拒绝 */
  deny: string[];
}

/** 可配置工具的一项元数据（设置页列表用） */
export interface PermissionToolInfo {
  name: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  requiresConfirmation: boolean;
  /** 控制流工具（finish / ask_user）：设置页必须禁用「禁用」选项 */
  protectedTool: boolean;
}
