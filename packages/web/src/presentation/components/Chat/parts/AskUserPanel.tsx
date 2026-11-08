/**
 * ask_user 回答面板
 *
 * 与确认按钮同层级：只在当前挂起的提问上可交互，历史卡片上的残留态不弹层。
 * 支持单选 / 多选 / 自由输入；提交成功前保持可再次点击（RPC 失败不关面板）。
 */

import { useState } from 'react';
import { Button, Checkbox, Input, Radio, Space, Typography } from 'antd';
import type { ToolCallSnapshot } from '@/domain/conversation';
import { useChatStore } from '@/presentation/store/chatStore';
import { useChatStream } from '@/presentation/hooks/useChatStream';
import { buildAskUserResponse, parseAskUserArguments } from './askUserResponse';

const { Text } = Typography;

interface AskUserPanelProps {
  toolCall: ToolCallSnapshot;
}

export default function AskUserPanel({ toolCall }: AskUserPanelProps) {
  const { answerUser } = useChatStream();
  const pendingAskId = useChatStore((s) => s.pendingAskId);
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const payload = parseAskUserArguments(toolCall.argumentsText);
  if (!payload || toolCall.id !== pendingAskId) return null;

  const response = buildAskUserResponse(selected, text);
  const submit = async () => {
    if (!response || submitting) return;
    setSubmitting(true);
    try {
      await answerUser(toolCall.id, response);
    } finally {
      setSubmitting(false);
    }
  };

  const optionNodes = payload.options.map((option) => ({
    label: (
      <Space direction="vertical" size={0}>
        <Text>{option.label}</Text>
        {option.description && <Text type="secondary">{option.description}</Text>}
      </Space>
    ),
    value: option.label,
  }));

  return (
    <div className="ask-user-panel">
      <Text strong>{payload.question}</Text>

      {payload.options.length > 0 &&
        (payload.allowMultiple ? (
          <Checkbox.Group
            options={optionNodes}
            value={selected}
            onChange={(values) => setSelected(values.map(String))}
          />
        ) : (
          <Radio.Group
            options={optionNodes}
            value={selected[0]}
            onChange={(event) => setSelected([String(event.target.value)])}
          />
        ))}

      <Input.TextArea
        rows={2}
        value={text}
        placeholder="或直接输入你的回答"
        onChange={(event) => setText(event.target.value)}
      />

      <Space>
        <Button
          size="small"
          type="primary"
          disabled={!response}
          loading={submitting}
          onClick={() => void submit()}
        >
          提交回答
        </Button>
        {text.trim() && payload.options.length > 0 && (
          <Text type="secondary">将按自由输入提交</Text>
        )}
      </Space>
    </div>
  );
}
