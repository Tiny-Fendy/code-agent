/**
 * useChatStream：presentation 访问会话能力的唯一入口
 *
 * 全部动作直接转发给 application 层的 ChatSessionService（方法为稳定的箭头函数，
 * 无需 useCallback 包装）；本 hook 只额外把领域状态换算成组件关心的布尔量。
 */

import { useChatStore } from '@/presentation/store/chatStore';
import { chatSession } from '@/application/createChatSession';
import type { ConversationStatus } from '@/domain/conversation';
import type { UserInputResponse } from '@code-agent/contracts';

export interface ChatStreamControls {
  send: (text: string) => void;
  stop: () => void;
  confirmTool: (ok: boolean) => void;
  answerUser: (toolCallId: string, response: UserInputResponse) => Promise<void>;
  retry: () => void;
  isStreaming: boolean;
  status: ConversationStatus;
}

export function useChatStream(): ChatStreamControls {
  const status = useChatStore((s) => s.status);

  return {
    send: chatSession.send,
    stop: chatSession.stop,
    confirmTool: chatSession.confirm,
    answerUser: chatSession.answerUser,
    retry: chatSession.retry,
    // awaitingConfirm 也属于「进行中」：输入框禁用、显示停止按钮
    isStreaming: status !== 'idle',
    status,
  };
}
