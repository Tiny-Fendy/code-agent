/**
 * 会话服务单例
 *
 * 把基础设施层的 rpc 客户端适配成应用层网关端口：
 * rpc 的流句柄结构上就是 ChatStreamPort，无需包装，只需转发方法。
 */

import { rpc } from '@/infrastructure/bridge';
import { ChatSessionService, type ChatGateway, type ChatStreamPort } from './ChatSessionService';

const gateway: ChatGateway = {
  // 运行期形状与 ChatStreamPort 完全一致（on / onEnd / abort）；
  // TS 无法证明两个泛型方法签名等价（Extract 在泛型参数下退化为联合），故在此断言一次。
  send: (text) => rpc.chat.send(text) as unknown as ChatStreamPort,
  confirmTool: (toolCallId, ok) => rpc.chat.confirmTool(toolCallId, ok),
  answerUserInput: (toolCallId, response) => rpc.chat.answerUserInput(toolCallId, response),
  getSession: () => rpc.chat.getSession(),
  setMode: (mode) => rpc.chat.setMode(mode),
  recover: () => rpc.chat.recover(),
  getVerificationSetup: () => rpc.chat.getVerificationSetup(),
  confirmVerification: (command, source) => rpc.chat.confirmVerification(command, source),
};

export const chatSession = new ChatSessionService(gateway);
