/**
 * 工具调用片段视图
 *
 * 展示工具名、参数、执行状态（执行中 / 等待确认 / 成功 / 失败 / 已拒绝）与结果。
 * 确认按钮交给 ToolConfirmActions，本组件只负责「卡片长什么样」。
 */

import { Alert, Card, Space, Tag, Typography } from 'antd';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
  LoadingOutlined,
  QuestionCircleOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { ToolCallSnapshot, ToolCallState } from '@/domain/conversation';
import ToolConfirmActions from './ToolConfirmActions';
import AskUserPanel from './AskUserPanel';

const { Text } = Typography;

const statusMap: Record<
  ToolCallState,
  { label: string; color: string; icon: React.ReactNode }
> = {
  running: { label: '执行中', color: 'processing', icon: <LoadingOutlined /> },
  awaitingConfirm: { label: '等待确认', color: 'warning', icon: <ExclamationCircleOutlined /> },
  awaitingInput: { label: '等待回答', color: 'warning', icon: <QuestionCircleOutlined /> },
  success: { label: '成功', color: 'success', icon: <CheckCircleOutlined /> },
  failed: { label: '失败', color: 'error', icon: <CloseCircleOutlined /> },
  denied: { label: '已拒绝', color: 'default', icon: <StopOutlined /> },
};

interface ToolCallPartViewProps {
  toolCall: ToolCallSnapshot;
}

export default function ToolCallPartView({ toolCall }: ToolCallPartViewProps) {
  const meta = statusMap[toolCall.status];

  return (
    <Card size="small" className="tool-call-card">
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        <Space>
          <Text strong>{toolCall.name}</Text>
          <Tag color={meta.color} icon={meta.icon}>
            {meta.label}
          </Tag>
        </Space>

        {toolCall.argumentsText && (
          <pre className="tool-call-args">
            <code>{toolCall.argumentsText}</code>
          </pre>
        )}

        {toolCall.destructive && (toolCall.status === 'awaitingConfirm' || toolCall.status === 'running') && (
          <Alert
            type="warning"
            showIcon
            message="此操作无法通过回滚撤销"
            description="命令的副作用（删除、安装、进程变更等）不在快照范围内。"
          />
        )}

        {toolCall.status === 'awaitingConfirm' && <ToolConfirmActions toolCallId={toolCall.id} />}

        {toolCall.status === 'awaitingInput' && <AskUserPanel toolCall={toolCall} />}

        {toolCall.result && (
          <div className="tool-call-result">
            <Text type="secondary">结果：</Text>
            <pre className="tool-call-result-content">
              <code>
                {toolCall.result.success
                  ? toolCall.result.content
                  : toolCall.result.error ?? '未知错误'}
              </code>
            </pre>
            {toolCall.result.interrupted && (
              <Alert
                type="warning"
                showIcon
                message="工具执行被中断，可能已产生副作用"
              />
            )}
          </div>
        )}
      </Space>
    </Card>
  );
}
