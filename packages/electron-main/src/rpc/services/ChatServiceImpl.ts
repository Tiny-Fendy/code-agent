/**
 * ChatService 实现：会话 ↔ RPC 的适配层
 *
 * 会话内核与宿主适配在 SessionHost（见 openspec/systems/session.md），本层只负责：
 * - 创建 RPC 流并桥接取消：句柄 abort → host.abort()
 * - 把内核终局 RunResult 翻译成契约 ChatSendResult（合并本轮验证/改动证据）
 * - 把忙锁 / 已关闭翻译为带业务码的失败终局（chat.BUSY / chat.CLOSED）
 * - 把 confirmTool 决议投递给会话，暴露 getSession 会话信息
 */

import type {
  AgentEvent,
  AgentMode,
  ChatSendResult,
  ChatService,
  RollbackResult,
  RunDiff,
  RunEvidence,
  RunTrace,
  SessionEvent,
  SessionId,
  SessionInfo,
  SessionListResult,
  SessionTranscript,
  TerminalErrorCode,
  UserInputCallback,
  UserInputRequest,
  UserInputResponse,
  VerificationConfig,
  VerificationSetup,
  VerificationSource,
} from '@code-agent/contracts';
import type { RpcStream } from '@code-agent/rpc/protocol';
import { createRpcStream } from '@code-agent/rpc/main';
import { SessionBusyError, SessionClosedError, SessionNotInitializedError } from '@code-agent/agent-core';
import type { RunResult } from '@code-agent/agent-core';
import type { SessionHost } from './SessionHost';

/** 业务错误码（服务前缀命名，见 systems/rpc-communication.md §5） */
const CHAT_ERROR_BUSY: TerminalErrorCode = 'chat.BUSY';
const CHAT_ERROR_CLOSED: TerminalErrorCode = 'chat.CLOSED';
const CHAT_ERROR_NOT_INITIALIZED: TerminalErrorCode = 'chat.NOT_INITIALIZED';

/** 等待用户作答的上限：超时按未作答收口，避免待决项永久挂起 */
const ASK_USER_TIMEOUT_MS = 5 * 60_000;

/** 待答项：回答到达或收口时统一清理定时器 */
interface PendingAsk {
  resolve: (response: UserInputResponse) => void;
}

/** ChatService 构造选项 */
export interface ChatServiceOptions {
  /**
   * 外部用户输入通道（非 RPC 宿主使用）。
   * 缺省时由本服务登记待答表，等待 `chat.answerUserInput` 桥接渲染侧回答。
   */
  onAskUser?: UserInputCallback;
}

/**
 * 内核终局证据 → 契约字段（缺省不写键，保持终局形状最小）
 *
 * `runId` 一并带出：终端据此读取差异 / 轨迹与回滚，不能只靠前端自造的轮次 id。
 */
function evidenceOf(result: RunResult): RunEvidence & { runId: string } {
  return {
    runId: result.runId,
    ...(result.verification ? { verification: result.verification } : {}),
    ...(result.filesChanged ? { filesChanged: true } : {}),
    ...(result.changeSet ? { changeSet: result.changeSet } : {}),
  };
}

/** 内核终局 → 契约终局（failed / interrupted 在 RPC 面归并到既有五态） */
function toSendResult(result: RunResult): ChatSendResult {
  const outcome = result.outcome;
  const evidence = evidenceOf(result);
  switch (outcome.status) {
    case 'failed':
      return {
        status: 'llmFailed',
        message: outcome.message,
        // 九分类字段必须贯通到 RPC，UI 才能按 kind 提示、按 retryable 决定重试
        kind: outcome.kind,
        retryable: outcome.retryable,
        attempts: outcome.attempts,
        hint: outcome.hint,
        ...evidence,
      };
    case 'interrupted':
      return { status: 'aborted', ...evidence };
    default:
      return { ...outcome, ...evidence };
  }
}

export class ChatServiceImpl implements ChatService {
  /** 服务注册名（契约 ServiceDef 显式声明，Router.registerAll 读取） */
  readonly serviceName = 'chat' as const;

  /** 待答表：toolCallId → 挂起的回答 */
  private readonly pendingAsks = new Map<string, PendingAsk>();
  private readonly onAskUser?: UserInputCallback;
  private askSeq = 0;

  constructor(
    private readonly sessionHost: SessionHost,
    options: ChatServiceOptions = {},
  ) {
    this.onAskUser = options.onAskUser;
    // 端口在会话 init 时固化：组合根必须在 init 前构造本服务
    this.sessionHost.setAskUserHandler((request) => this.awaitUserInput(request));
  }

  send(message: string): RpcStream<AgentEvent, ChatSendResult> {
    let generator: AsyncGenerator<AgentEvent, ChatSendResult>;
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
      if (err instanceof SessionNotInitializedError) {
        return this.failedStream(CHAT_ERROR_NOT_INITIALIZED, err.message);
      }
      throw err;
    }

    // 形态 B：拉模式包装，生成器 return 的 ChatSendResult 即流终局结果
    const stream = createRpcStream(generator);
    // 取消链路：先解除确认/提问等待，再让内核在检查点停止
    stream.onAbort(() => {
      this.settleAsks();
      this.sessionHost.abort();
    });
    return stream;
  }

  async confirmTool(toolCallId: string, ok: boolean): Promise<void> {
    this.sessionHost.confirm(toolCallId, ok);
  }

  /** 回答 ask_user：first-wins，未知或重复提交静默忽略 */
  async answerUserInput(toolCallId: string, response: UserInputResponse): Promise<void> {
    const pending = this.pendingAsks.get(toolCallId);
    if (!pending) return;
    this.pendingAsks.delete(toolCallId);
    pending.resolve(response);
  }

  async getSession(): Promise<SessionInfo> {
    return this.sessionHost.getSessionInfo();
  }

  /** 切换会话模式（plan / build）；仅空闲会话可切，忙或已关闭抛错 */
  async setMode(mode: AgentMode): Promise<SessionInfo> {
    return this.sessionHost.setMode(mode);
  }

  /**
   * 重连恢复：收口渲染进程失联后遗留的轮次
   *
   * reload 后旧流无人消费，会话可能停在 awaiting_confirm；先收口待答项，
   * 再让宿主中止孤儿轮次，返回恢复后的会话信息（正常情况下已是 idle）。
   */
  async recover(): Promise<SessionInfo> {
    this.settleAsks();
    await this.sessionHost.recover();
    return this.sessionHost.getSessionInfo();
  }

  async listSessions(): Promise<SessionListResult> {
    return this.sessionHost.listSessions();
  }

  async getTranscript(sessionId: SessionId): Promise<SessionTranscript> {
    return this.sessionHost.getTranscript(sessionId);
  }

  /** 读取一轮变更差异（只读，基于写前快照与当前工作区） */
  async getRunDiff(sessionId: SessionId, runId: string): Promise<RunDiff> {
    return this.sessionHost.getRunDiff(sessionId, runId);
  }

  /** 回滚一轮变更；`files` 缺省表示全部 */
  async rollbackRun(
    sessionId: SessionId,
    runId: string,
    files?: string[],
  ): Promise<RollbackResult> {
    return this.sessionHost.rollbackRun(sessionId, runId, files);
  }

  /** 读取一轮运行轨迹（只读） */
  async getRunTrace(sessionId: SessionId, runId: string): Promise<RunTrace> {
    return this.sessionHost.getRunTrace(sessionId, runId);
  }

  /** 新建会话：先收口旧会话的待答项，避免回调悬空 */
  async createSession(): Promise<SessionInfo> {
    this.settleAsks();
    return this.sessionHost.newSession();
  }

  async getVerificationSetup(): Promise<VerificationSetup> {
    return this.sessionHost.getVerificationSetup();
  }

  async confirmVerification(
    command: string,
    source?: VerificationSource,
  ): Promise<VerificationConfig> {
    return this.sessionHost.confirmVerification(command, source);
  }

  /** 内核事件流 → 契约事件流，终局做形态翻译 */
  private async *bridge(
    gen: AsyncGenerator<SessionEvent, RunResult>,
  ): AsyncGenerator<AgentEvent, ChatSendResult> {
    try {
      let next = await gen.next();
      while (!next.done) {
        yield next.value;
        next = await gen.next();
      }
      return toSendResult(next.value);
    } finally {
      // 正常终局 / 异常 / 外部 return 都收口待答项，绝不让宿主回调悬空
      this.settleAsks();
      // 外部 return 时把关闭信号传到内核，由 SessionHost 完成中断收口
      void gen.return(undefined as unknown as RunResult).catch(() => {});
    }
  }

  /** ask_user 端口实现：外部通道优先，否则登记待答表等待 RPC 回答 */
  private awaitUserInput(request: UserInputRequest): Promise<UserInputResponse> {
    if (this.onAskUser) return this.onAskUser(request);

    const key = request.toolCallId ?? `anonymous:${++this.askSeq}`;
    return new Promise<UserInputResponse>((resolve) => {
      const existing = this.pendingAsks.get(key);
      if (existing) {
        this.pendingAsks.delete(key);
        existing.resolve({});
      }

      const timer = setTimeout(() => {
        if (!this.pendingAsks.delete(key)) return;
        resolve({});
      }, ASK_USER_TIMEOUT_MS);
      timer.unref?.();

      this.pendingAsks.set(key, {
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
      });
    });
  }

  /** 待答项统一收口为「未作答」，由内核翻译为错误观察 */
  private settleAsks(): void {
    if (this.pendingAsks.size === 0) return;
    const pending = [...this.pendingAsks.values()];
    this.pendingAsks.clear();
    for (const entry of pending) entry.resolve({});
  }

  private failedStream(code: TerminalErrorCode, message: string): RpcStream<AgentEvent, ChatSendResult> {
    const failed = createRpcStream<AgentEvent, ChatSendResult>();
    failed.error({ code, message });
    return failed;
  }
}
