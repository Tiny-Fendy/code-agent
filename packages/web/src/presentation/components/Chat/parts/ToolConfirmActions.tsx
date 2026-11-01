/**
 * 工具确认操作区
 *
 * 仅当前挂起的确认可点：历史卡片残留 awaitingConfirm 态时按钮置灰，
 * 避免误触 confirmTool 决议了别的在途确认。
 */

import { Button, Space } from 'antd';
import { useChatStore } from '@/presentation/store/chatStore';
import { useChatStream } from '@/presentation/hooks/useChatStream';

interface ToolConfirmActionsProps {
  toolCallId: string;
}

export default function ToolConfirmActions({ toolCallId }: ToolConfirmActionsProps) {
  const { confirmTool } = useChatStream();
  const pendingConfirmId = useChatStore((s) => s.pendingConfirmId);
  const confirmable = toolCallId === pendingConfirmId;

  return (
    <Space>
      <Button
        size="small"
        type="primary"
        disabled={!confirmable}
        onClick={() => confirmTool(true)}
      >
        允许
      </Button>
      <Button size="small" danger disabled={!confirmable} onClick={() => confirmTool(false)}>
        拒绝
      </Button>
    </Space>
  );
}
