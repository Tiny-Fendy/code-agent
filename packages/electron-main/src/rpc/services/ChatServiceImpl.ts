/**
 * ChatService 实现：会话 ↔ RPC 的适配层
 *
 * 会话内核与宿主适配在 SessionHost（见 openspec/systems/session.md），本层只负责：
 * - 创建 RPC 流并桥接取消：句柄 abort → host.abort()
 * - 把内核终局 RunResult 翻译成契约 SendResult
 * - 把忙锁 / 已关闭翻译为带业务码的失败终局（chat.BUSY / chat.CLOSED）
 * - 把 confirmTool 决议投递给会话，暴露 getSession 会话信息
 */

import type {
  AgentEvent,
  ChatService,
  SendResult,
  SessionEvent,
  SessionInfo,
  RunOutcome,
  TerminalErrorCode,
} from '@code-agent/contracts';
import type { RpcStream } from '@code-agent/rpc/protocol';
import { createRpcStream } from '@code-agent/rpc/main';
import { SessionBusyError, SessionClosedError } from '@code-agent/agent-core';
import type { RunResult } from '@code-agent/agent-core';
import type { SessionHost } from './SessionHost';

/** 业务错误码（服务前缀命名，见 systems/rpc-communication.md §5） */
const CHAT_ERROR_BUSY: TerminalErrorCode = 'chat.BUSY';
const CHAT_ERROR_CLOSED: TerminalErrorCode = 'chat.CLOSED';

/** 内核终局 → 契约终局（failed / interrupted 在 RPC 面归并到既有五态） */
function toSendResult(outcome: RunOutcome): SendResult {
  switch (outcome.status) {
    case 'failed':
      return { status: 'llmFailed', message: outcome.message };
    case 'interrupted':
      return { status: 'aborted' };
    default:
      return outcome;
  }
}

export class ChatServiceImpl implements ChatService {
  /** 服务注册名（契约 ServiceDef 显式声明，Router.registerAll 读取） */
  readonly serviceName = 'chat' as const;

  constructor(private readonly sessionHost: SessionHost) {}

  send(message: string): RpcStream<AgentEvent, SendResult> {
    let generator: AsyncGenerator<AgentEvent, SendResult>;
    try {
      generator = this.bridge(this.sessionHost.send(message));
    } catch (err) {
      // 忙锁 / 已关闭用失败流承载业务码；直接 throw 会被 Router 包成 RPC_HANDLER_ERROR
      if (err instanceof SessionBusyError) {
        return this.failedStream(CHAT_ERROR_BUSY, err.message);
      }
      if (err instanceof SessionClosedError) {
        return this.failedStream(CHAT_ERROR_CLOSED, err.message);
      }
      throw err;
    }

    // 形态 B：拉模式包装，生成器 return 的 SendResult 即流终局结果
    const stream = createRpcStream(generator);
    // 取消链路：先解除确认等待，再让内核在检查点停止
    stream.onAbort(() => this.sessionHost.abort());
    return stream;
  }

  async confirmTool(toolCallId: string, ok: boolean): Promise<void> {
    this.sessionHost.confirm(toolCallId, ok);
  }

  async getSession(): Promise<SessionInfo> {
    return this.sessionHost.getSessionInfo();
  }

  /** 内核事件流 → 契约事件流，终局做形态翻译 */
  private async *bridge(
    gen: AsyncGenerator<SessionEvent, RunResult>,
  ): AsyncGenerator<AgentEvent, SendResult> {
    let next = await gen.next();
    while (!next.done) {
      yield next.value;
      next = await gen.next();
    }
    return toSendResult(next.value.outcome);
  }

  private failedStream(code: TerminalErrorCode, message: string): RpcStream<AgentEvent, SendResult> {
    const failed = createRpcStream<AgentEvent, SendResult>();
    failed.error({ code, message });
    return failed;
  }
}
