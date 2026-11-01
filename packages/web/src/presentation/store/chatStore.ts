/**
 * 对话 store：领域聚合的纯镜像
 *
 * 不含任何业务逻辑——只是把 Conversation 的快照同步到 zustand，
 * 供组件以选择器订阅。状态变更的唯一入口是 application 层的 ChatSessionService。
 *
 * 为什么还需要 zustand：组件里按字段选择器订阅（useChatStore(s => s.messages)）
 * 能避免整树重渲；快照按消息级缓存，未变更消息引用稳定，配合 memo 可精确到消息粒度。
 */

import { create } from 'zustand';
import type { ConversationSnapshot } from '@/domain/conversation';
import { chatSession } from '@/application/createChatSession';

export const useChatStore = create<ConversationSnapshot>(() => chatSession.getSnapshot());

/** 聚合每次变更后推送新快照；快照内部引用稳定，选择器相等性判断不受影响 */
chatSession.subscribe(() => {
  useChatStore.setState(chatSession.getSnapshot());
});
