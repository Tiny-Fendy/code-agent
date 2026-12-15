/**
 * Run 详情抽屉
 *
 * 「变更」页签展示本轮逐文件差异与回滚入口；「运行」页签展示轨迹（结构元数据）。
 * 回滚是破坏性操作：一律二次确认，并明确提示会覆盖本轮之后的改动。
 */

import { Alert, Button, Drawer, Empty, Modal, Space, Spin, Tabs, Tag, Typography } from 'antd';
import type { FileDiff, TraceEntry } from '@code-agent/contracts';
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

const TRACE_META: Record<TraceEntry['type'], { color: string; label: string }> = {
  run_start: { color: 'default', label: '开始' },
  step: { color: 'blue', label: '思考' },
  retry: { color: 'orange', label: '重试' },
  compact: { color: 'purple', label: '压缩' },
  tool_start: { color: 'geekblue', label: '工具' },
  tool_confirm: { color: 'gold', label: '确认' },
  tool_end: { color: 'green', label: '工具结果' },
  end: { color: 'default', label: '结束' },
};

/** 轨迹条目的单行摘要：只展示结构信息，不含正文与工具参数 */
function traceText(entry: TraceEntry): string {
  switch (entry.type) {
    case 'run_start':
      return `第 ${entry.index} 轮开始`;
    case 'step':
      return `Step ${entry.step} · 尝试 ${entry.attempt} · 文本 ${entry.textChars} 字 · 工具调用 ${entry.toolCalls}`;
    case 'retry':
      return `Step ${entry.step} 第 ${entry.attempt} 次重试 · ${entry.kind} · 等待 ${entry.delayMs}ms`;
    case 'compact':
      return `上下文压缩 ${entry.before} → ${entry.after}`;
    case 'tool_start':
      return `${entry.toolName} 开始执行`;
    case 'tool_confirm':
      return `${entry.toolName} 等待确认`;
    case 'tool_end': {
      const parts = [
        `${entry.toolName} ${entry.ok ? '成功' : '失败'}`,
        `${entry.chars} 字`,
        ...(entry.interrupted ? ['已中断'] : []),
        ...(entry.durationMs === undefined ? [] : [`${entry.durationMs}ms`]),
      ];
      return parts.join(' · ');
    }
    case 'end':
      return `运行结束 · ${entry.status} · ${entry.durationMs}ms`;
  }
}

function TracePanel() {
  const trace = useRunDetailStore((s) => s.trace);
  const traceLoading = useRunDetailStore((s) => s.traceLoading);
  const traceError = useRunDetailStore((s) => s.traceError);

  if (traceLoading) {
    return (
      <div style={{ padding: 32, textAlign: 'center' }}>
        <Spin />
      </div>
    );
  }
  if (traceError) return <Alert type="error" showIcon message={traceError} />;
  if (!trace || trace.status === 'missing' || trace.entries.length === 0) {
    return <Empty description="本轮没有运行轨迹（旧版本 Run 或未开启轨迹）" />;
  }

  return (
    <div>
      {trace.status === 'crashed' && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="本轮未正常结束"
          description="进程在运行中被终止，以下为已落盘的轨迹；Run 记录不会被改写，恢复仍走既有会话恢复语义。"
        />
      )}
      {trace.truncated && (
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          轨迹较长，仅显示最近 200 条。
        </Typography.Text>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {trace.entries.map((entry, index) => (
          <div
            key={`${entry.type}-${entry.at}-${index}`}
            style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 12 }}
          >
            <Typography.Text type="secondary" style={{ width: 64, flexShrink: 0 }}>
              {new Date(entry.at).toLocaleTimeString()}
            </Typography.Text>
            <Tag color={TRACE_META[entry.type].color} style={{ marginInlineEnd: 0 }}>
              {TRACE_META[entry.type].label}
            </Tag>
            <Typography.Text>{traceText(entry)}</Typography.Text>
          </div>
        ))}
      </div>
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
          { key: 'trace', label: '运行', children: <TracePanel /> },
        ]}
      />
    </Drawer>
  );
}
