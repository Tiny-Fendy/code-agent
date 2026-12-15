/**
 * 单条消息容器
 *
 * 只负责：左右气泡布局、按片段顺序分派渲染、思考中占位、消息级错误。
 * 具体内容形态由 partRenderers 注册表决定。
 */

import { Fragment } from 'react';
import { Button, Typography } from 'antd';
import type { MessageSnapshot } from '@/domain/conversation';
import { partKey, renderPart } from './partRenderers';
import MessageErrorNotice from './MessageErrorNotice';
import RunVerificationNotice from './RunVerificationNotice';
import { useChatStream } from '@/presentation/hooks/useChatStream';
import { useRunDetailStore } from '@/presentation/store/runDetailStore';

const { Text } = Typography;

interface MessageItemProps {
  message: MessageSnapshot;
  /** 是否为会话最后一条消息：重试只能作用于最新一轮，历史消息不提供入口 */
  isLast: boolean;
}

export default function MessageItem({ message: msg, isLast }: MessageItemProps) {
  const { retry, isStreaming } = useChatStream();
  const isUser = msg.role === 'user';
  const ctx = { role: msg.role, streaming: msg.streaming };
  // 只有错误、没有任何内容的助手消息（如鉴权失败）不渲染空气泡，仅显示错误提示
  const showBubble = msg.parts.length > 0 || msg.streaming;

  return (
    <div className={`message-item ${isUser ? 'message-user' : 'message-assistant'}`}>
      {showBubble && (
        <div className="message-bubble">
          {msg.parts.map((part, idx) => (
            <Fragment key={partKey(part, idx)}>{renderPart(part, ctx)}</Fragment>
          ))}

          {/* 流式中且没有内容：显示「思考中」占位 */}
          {msg.streaming && msg.parts.length === 0 && (
            <Text type="secondary" italic>
              思考中…
            </Text>
          )}
        </div>
      )}

      {msg.error && (
        <MessageErrorNotice
          error={msg.error}
          canRetry={
            isLast &&
            !isStreaming &&
            msg.error.kind !== 'aborted' &&
            msg.error.retryable !== false
          }
          onRetry={retry}
        />
      )}

      {!isUser && <RunVerificationNotice message={msg} />}

      {!isUser && msg.runId && msg.changeSet && (
        <Button
          type="link"
          size="small"
          style={{ paddingLeft: 0 }}
          onClick={() => {
            if (msg.runId) void useRunDetailStore.getState().openRun(msg.runId);
          }}
        >
          查看变更（{msg.changeSet.files.length}）
        </Button>
      )}
    </div>
  );
}
