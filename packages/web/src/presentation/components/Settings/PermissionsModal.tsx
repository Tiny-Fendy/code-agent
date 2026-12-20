/**
 * 工具权限面板
 *
 * 只做按工具名的三态选择：默认（每次确认）/ 允许（跳过确认）/ 禁用（模型不可见）。
 * 控制流工具（finish / ask_user）不允许禁用，选项置灰。
 *
 * 保存后：确认与拒绝判定立即生效；工具可见性属于会话级快照，
 * 当前会话仍能看见被禁用的工具，新会话或恢复后才消失（见第九期 change 9.3）。
 */

import { useEffect, useState } from 'react';
import { Alert, Button, Modal, Select, Space, Spin, Tag, message } from 'antd';
import type { PermissionRules, PermissionToolInfo } from '@code-agent/contracts';
import { usePermissionsStore } from '@/presentation/store/permissionsStore';

type RuleValue = 'default' | 'allow' | 'deny';

function valueOf(rules: PermissionRules, name: string): RuleValue {
  if (rules.deny.includes(name)) return 'deny';
  if (rules.allow.includes(name)) return 'allow';
  return 'default';
}

function withValue(rules: PermissionRules, name: string, value: RuleValue): PermissionRules {
  const allow = rules.allow.filter((item) => item !== name);
  const deny = rules.deny.filter((item) => item !== name);
  if (value === 'allow') allow.push(name);
  if (value === 'deny') deny.push(name);
  return { allow, deny };
}

export default function PermissionsModal() {
  const open = usePermissionsStore((s) => s.open);
  const tools = usePermissionsStore((s) => s.tools);
  const storedRules = usePermissionsStore((s) => s.rules);
  const loading = usePermissionsStore((s) => s.loading);
  const saving = usePermissionsStore((s) => s.saving);
  const closePermissions = usePermissionsStore((s) => s.closePermissions);
  const load = usePermissionsStore((s) => s.load);
  const save = usePermissionsStore((s) => s.save);

  /** 编辑态：与已保存规则分离，取消不写盘 */
  const [draft, setDraft] = useState<PermissionRules>(storedRules);

  useEffect(() => {
    if (!open) return;
    load().catch((err: unknown) => {
      message.error(`读取权限规则失败：${err instanceof Error ? err.message : String(err)}`);
    });
  }, [open, load]);

  // 每次打开或规则回填后重置草稿
  useEffect(() => {
    if (open) setDraft(storedRules);
  }, [open, storedRules]);

  const handleSave = async () => {
    try {
      await save(draft);
      message.success('权限规则已保存');
      closePermissions();
    } catch (err) {
      message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <Modal
      open={open}
      title="工具权限"
      onCancel={closePermissions}
      width={640}
      footer={[
        <Button key="cancel" onClick={closePermissions}>
          取消
        </Button>,
        <Button key="save" type="primary" onClick={handleSave} loading={saving}>
          保存
        </Button>,
      ]}
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="按工具名生效，不区分参数"
        description="允许后不再弹出确认；禁用后模型看不到该工具，执行前也会被拒绝。危险命令黑名单仍然独立生效。"
      />

      {loading ? (
        <Spin />
      ) : (
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          {tools.map((tool) => (
            <ToolRow
              key={tool.name}
              tool={tool}
              value={valueOf(draft, tool.name)}
              onChange={(value) => setDraft((prev) => withValue(prev, tool.name, value))}
            />
          ))}
        </Space>
      )}
    </Modal>
  );
}

function ToolRow({
  tool,
  value,
  onChange,
}: {
  tool: PermissionToolInfo;
  value: RuleValue;
  onChange: (value: RuleValue) => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <code style={{ minWidth: 140 }}>{tool.name}</code>
      <div style={{ flex: 1, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        {tool.readOnly && <Tag>只读</Tag>}
        {tool.requiresConfirmation && <Tag color="orange">需确认</Tag>}
        {tool.destructive && <Tag color="red">高危</Tag>}
        {tool.protectedTool && <Tag color="blue">控制流</Tag>}
      </div>
      <Select<RuleValue>
        size="small"
        style={{ width: 180 }}
        value={tool.protectedTool ? 'default' : value}
        disabled={tool.protectedTool}
        onChange={onChange}
        options={[
          { value: 'default', label: '默认（每次确认）' },
          { value: 'allow', label: '允许（跳过确认）' },
          { value: 'deny', label: '禁用（模型不可见）' },
        ]}
      />
    </div>
  );
}
