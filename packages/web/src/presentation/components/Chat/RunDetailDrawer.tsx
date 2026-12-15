/**
 * Run 详情抽屉
 *
 * 「变更」页签展示本轮逐文件差异与回滚入口；「运行」页签预留给 7.8 的轨迹视图。
 * 回滚是破坏性操作：一律二次确认，并明确提示会覆盖本轮之后的改动。
 */

import { Alert, Button, Drawer, Empty, Modal, Space, Spin, Tabs, Tag, Typography } from 'antd';
import type { FileDiff } from '@code-agent/contracts';
import { useRunDetailStore } from '@/presentation/store/runDetailStore';

const STATUS_META: Record<FileDiff['status'], { color: string; label: string }> = {
  added: { color: 'green', label: '新增' },
  modified: { color: 'blue', label: '修改' },
  deleted: { color: 'red', label: '删除' },
};

const DIFF_STYLE = {
  margin: 0,
  padding: '8px 10px',
  maxHeight: 320,
  overflow: 'auto',
  fontSize: 12,
  lineHeight: 1.5,
  background: 'rgba(0, 0, 0, 0.03)',
  borderRadius: 6,
  whiteSpace: 'pre-wrap' as const,
  wordBreak: 'break-all' as const,
};

function ChangePanel() {
  const files = useRunDetailStore((s) => s.files);
  const loading = useRunDetailStore((s) => s.loading);
  const rolling = useRunDetailStore((s) => s.rolling);
  const error = useRunDetailStore((s) => s.error);
  const rollback = useRunDetailStore((s) => s.rollback);

  const confirmRollback = (paths: string[] | undefined, label: string) => {
    Modal.confirm({
      title: `回滚${label}`,
      content: '回滚会覆盖这些文件在本轮之后的所有改动，且不可撤销。确定继续？',
      okText: '回滚',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await rollback(paths);
      },
    });
  };

  if (loading) {
    return (
      <div style={{ padding: 32, textAlign: 'center' }}>
        <Spin />
      </div>
    );
  }
  if (error) return <Alert type="error" showIcon message={error} />;
  if (files.length === 0) {
    return <Empty description="本轮没有文件变更（或未开启快照）" />;
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
        <Typography.Text type="secondary">共 {files.length} 个文件</Typography.Text>
        <Button size="small" danger loading={rolling} onClick={() => confirmRollback(undefined, '全部变更')}>
          全部回滚
        </Button>
      </div>

      {files.map((file) => (
        <div key={file.path} style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
            <Space size={6}>
              <Tag color={STATUS_META[file.status].color}>{STATUS_META[file.status].label}</Tag>
              <Typography.Text code>{file.path}</Typography.Text>
              {file.binary && <Tag>二进制</Tag>}
              {file.truncated && <Tag color="orange">已截断</Tag>}
            </Space>
            <Button
              size="small"
              type="link"
              danger
              loading={rolling}
              onClick={() => confirmRollback([file.path], ` ${file.path}`)}
            >
              回滚此文件
            </Button>
          </div>
          {file.diff ? (
            <pre style={DIFF_STYLE}>{file.diff}</pre>
          ) : (
            <Typography.Text type="secondary">无文本差异</Typography.Text>
          )}
        </div>
      ))}
    </div>
  );
}

export default function RunDetailDrawer() {
  const open = useRunDetailStore((s) => s.open);
  const runId = useRunDetailStore((s) => s.runId);
  const close = useRunDetailStore((s) => s.close);

  return (
    <Drawer
      title={runId ? `Run 详情 · ${runId.slice(0, 8)}` : 'Run 详情'}
      width={720}
      open={open}
      onClose={close}
      destroyOnClose
    >
      <Tabs
        items={[
          { key: 'changes', label: '变更', children: <ChangePanel /> },
          {
            key: 'trace',
            label: '运行',
            children: <Empty description="运行轨迹将在后续版本提供" />,
          },
        ]}
      />
    </Drawer>
  );
}
