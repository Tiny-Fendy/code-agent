/**
 * 消息级错误提示
 *
 * 把领域错误 kind 翻译成用户可读文案，并在可重试时提供重试入口。
 */

import { Alert, Button } from 'antd';
import { RedoOutlined } from '@ant-design/icons';
import type { RunError } from '@/domain/conversation';

interface MessageErrorNoticeProps {
  error: RunError;
  /** 在途或中断类错误不提供重试 */
  canRetry: boolean;
  onRetry: () => void;
}

function messageOf(error: RunError): string {
  switch (error.kind) {
    case 'aborted':
      return '已停止';
    case 'maxSteps':
      return '已达最大思考步数，任务可能未完成';
    case 'llmFailed': {
      const base = error.hint ?? error.message ?? '对话失败';
      return error.attempts && error.attempts > 1
        ? `${base}（已尝试 ${error.attempts} 次）`
        : base;
    }
    case 'rpcFailed':
      return error.message ?? '对话失败';
  }
}

export default function MessageErrorNotice({
  error,
  canRetry,
  onRetry,
}: MessageErrorNoticeProps) {
  return (
    <Alert
      className="message-error"
      type={error.kind === 'aborted' ? 'info' : 'error'}
      message={messageOf(error)}
      action={
        canRetry ? (
          <Button size="small" icon={<RedoOutlined />} onClick={onRetry}>
            重试
          </Button>
        ) : undefined
      }
      showIcon
    />
  );
}
