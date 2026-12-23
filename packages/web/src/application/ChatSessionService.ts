/**
 * 会话应用服务：I/O 编排者
 *
 * 职责边界（与 Conversation 聚合根的分工）：
 * - 本服务持有 I/O 资源（流句柄）、编排异步时序、把 RPC 结果翻译成领域调用
 * - Conversation 只做同步状态变更与不变量校验，不认识 RPC
 *
 * 不变量：同一时刻至多一条在途流；状态变更一定发生在对应 I/O 之后
 * （例如工具确认必须 rpc 成功后才回填领域，避免界面显示与主进程不一致）。
 *
 * 为什么流句柄放在服务里而不是模块级变量：服务是单例，句柄随会话生命周期管理，
 * 且 ChatInput / MessageItem / ToolCallCard 都经同一服务停止流，天然共享。
 */

import type {
  AgentEvent,
  SessionInfo,
  UserInputResponse,
  VerificationConfig,
  VerificationSetup,
  VerificationSource,
} from '@code-agent/contracts';
import { Conversation, type ConversationSnapshot } from '@/domain/conversation';
import {
  applyWireEvent,
  endTurnFromWire,
  type ChatStreamEnd,
} from './intake/wireIntake';

/**
 * 一条会话流的最小消费面（端口）
 *
 * 只声明应用层用得到的能力，不依赖 RPC 库类型：
 * 基础设施层的实现（RpcStreamHandle）结构上满足本接口即可注入。
 */
export interface ChatStreamPort {
  on<T extends AgentEvent['type']>(
    type: T,
    cb: (data: Extract<AgentEvent, { type: T }>['data']) => void,
  ): () => void;
  onEnd(cb: (end: ChatStreamEnd) => void): () => void;
  abort(): void;
}

/** 会话网关端口：由基础设施层实现（rpc 客户端），便于应用层无 mock 依赖地测试 */
export interface ChatGateway {
  send(text: string): ChatStreamPort;
  confirmTool(toolCallId: string, ok: boolean): Promise<void>;
  answerUserInput(toolCallId: string, response: UserInputResponse): Promise<void>;
  /** 读取主进程会话信息（sessionId 用于绑定 Conversation.id） */
  getSession(): Promise<SessionInfo>;
  /**
   * 切换会话模式（plan / build）
   *
   * 仅空闲会话可切：流式中调用会被内核拒绝。
   */
  setMode(mode: SessionInfo['mode']): Promise<SessionInfo>;
  /**
   * 重连恢复：收口渲染进程失联后遗留的轮次，返回恢复后的会话信息
   *
   * 仅在启动时检测到主进程仍处于非 idle 状态时调用。
   */
  recover(): Promise<SessionInfo>;
  /** 验证路径探测（只读）：已配置或返回建议命令 */
  getVerificationSetup(): Promise<VerificationSetup>;
  /** 确认验证命令：主进程写入工作区 `.agent/` */
  confirmVerification(command: string, source?: VerificationSource): Promise<VerificationConfig>;
}

export class ChatSessionService {
  private readonly conversation: Conversation;
  private readonly gateway: ChatGateway;
  /**
   * 全局唯一在途流及其归属轮次
   *
   * runId 与句柄绑定存放：事件必须按轮次路由，否则旧流迟到的事件
   * （文本、收口、onEnd）会写到已经开始的下一轮上。
   */
  private active: { stream: ChatStreamPort; runId: string } | null = null;

  constructor(gateway: ChatGateway, conversation: Conversation = new Conversation()) {
    this.gateway = gateway;
    this.conversation = conversation;
    // 异步绑定真实 sessionId；失败只记录日志，会话仍可用占位 id
    void gateway
      .getSession()
      .then((info) => {
        this.conversation.bindSessionId(info.sessionId);
        this.conversation.setProjectMemoryOversized(
          Boolean(info.scope.projectMemory?.oversized),
        );
        // 模式与清单随会话信息下发：恢复/刷新后界面立刻回到真实状态
        this.conversation.setMode(info.mode);
        this.conversation.setTodos(info.todos);
        if (info.status === 'idle') return;
        // 渲染进程重连：主进程仍挂着上一轮的孤儿轮次（如 awaiting_confirm），
        // 旧流句柄已不存在，不收口的话后续 send 会一直命中 chat.BUSY。
        return gateway.recover().then((recovered) => {
          this.conversation.setProjectMemoryOversized(
            Boolean(recovered.scope.projectMemory?.oversized),
          );
          this.conversation.setMode(recovered.mode);
          this.conversation.setTodos(recovered.todos);
        });
      })
      .catch((err: unknown) => console.error('会话初始化失败', err));
  }

  // ---- 只读面（presentation 的数据源）----

  getSnapshot(): ConversationSnapshot {
    return this.conversation.getSnapshot();
  }

  /** 当前绑定的主进程 sessionId（供历史切换与测试断言） */
  get sessionId(): string {
    return this.conversation.id;
  }

  subscribe(listener: () => void): () => void {
    return this.conversation.subscribe(listener);
  }

  /**
   * 切换模式
   *
   * 先落主进程、成功后才改领域状态：与工具确认一致，界面不抢先显示"已切换"。
   * 内核拒绝（忙 / 已关闭）时异常上抛给调用方提示。
   */
  setMode = async (mode: SessionInfo['mode']): Promise<void> => {
    const info = await this.gateway.setMode(mode);
    this.conversation.setMode(info.mode);
    this.conversation.setTodos(info.todos);
  };

  // ---- 动作（供 presentation 调用）----

  /** 发送一条消息；空白输入或在途时忽略 */
  send = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed || this.active) return;

    const runId = this.conversation.beginRun(trimmed);

    let stream: ChatStreamPort;
    try {
      stream = this.gateway.send(trimmed);
    } catch (err) {
      // 同步建流失败（IPC 不可用等）：直接按 RPC 失败收口，界面可重试
      this.conversation.endRun(runId, {
        kind: 'rpcFailed',
        message: err instanceof Error ? err.message : '发送失败',
      });
      return;
    }

    this.active = { stream, runId };
    this.attach(stream, runId);
  };

  /** 停止当前流：先取消（终局由 stream 的 onEnd 兜底），再本地收口保证界面即时复位 */
  stop = (): void => {
    const active = this.active;
    if (!active) return;
    this.active = null;
    active.stream.abort();
    this.conversation.endRun(active.runId, { kind: 'aborted' });
  };

  /**
   * 决议挂起的工具确认
   *
   * 必须先等主进程确认成功再改领域状态：否则用户看到「已放行」但 agent 从未收到决议。
   * rpc 失败时保持挂起，允许再次点击。
   */
  confirm = async (ok: boolean): Promise<void> => {
    const toolCallId = this.conversation.pendingConfirmId;
    if (!toolCallId) return;

    try {
      await this.gateway.confirmTool(toolCallId, ok);
    } catch (err) {
      console.error('confirmTool 失败', err);
      return;
    }
    this.conversation.resolveConfirm(toolCallId, ok);
  };

  /**
   * 回答挂起的 ask_user
   *
   * 与 confirm 同一套顺序：RPC 成功后才回填领域状态，失败保持挂起可重试。
   */
  answerUser = async (
    toolCallId: string,
    response: UserInputResponse,
  ): Promise<void> => {
    if (this.conversation.pendingAskId !== toolCallId) return;

    try {
      await this.gateway.answerUserInput(toolCallId, response);
    } catch (err) {
      console.error('answerUserInput 失败', err);
      return;
    }
    this.conversation.resolveAsk(toolCallId);
  };

  /** 重试：重发最后一轮的用户输入（仅在空闲时允许） */
  retry = (): void => {
    if (this.active) return;
    const text = this.conversation.retryTarget;
    if (text) this.send(text);
  };

  /** 清空会话；在途流先取消，避免清空后仍有事件写入 */
  clear = (): void => {
    const active = this.active;
    this.active = null;
    active?.stream.abort();
    this.conversation.clear();
  };

  /**
   * 切换到新建会话：取消在途流、清空领域状态并绑定新 sessionId。
   * 主进程已完成新建；这里只做本地复位，失败重试由调用方处理。
   */
  newSession = (sessionId: string, projectMemoryOversized = false): void => {
    const active = this.active;
    this.active = null;
    active?.stream.abort();
    this.conversation.clear();
    this.conversation.bindSessionId(sessionId);
    this.conversation.setProjectMemoryOversized(projectMemoryOversized);
  };

  // ---- 内部 ----

  /** 把 7 种过程事件与终局按 runId 接到聚合上（逐类订阅，保留精确类型，无需断言） */
  private attach(stream: ChatStreamPort, runId: string): void {
    const conv = this.conversation;
    stream.on('text_delta', (data) =>
      applyWireEvent(conv, runId, { type: 'text_delta', data }),
    );
    stream.on('tool_call_delta', (data) =>
      applyWireEvent(conv, runId, { type: 'tool_call_delta', data }),
    );
    stream.on('tool_call_start', (data) =>
      applyWireEvent(conv, runId, { type: 'tool_call_start', data }),
    );
    stream.on('tool_call_confirm', (data) =>
      applyWireEvent(conv, runId, { type: 'tool_call_confirm', data }),
    );
    stream.on('tool_call_result', (data) =>
      applyWireEvent(conv, runId, { type: 'tool_call_result', data }),
    );
    stream.on('message_complete', (data) =>
      applyWireEvent(conv, runId, { type: 'message_complete', data }),
    );
    stream.on('context_compact', (data) =>
      applyWireEvent(conv, runId, { type: 'context_compact', data }),
    );

    stream.onEnd((end) => {
      if (this.active?.stream === stream) this.active = null;
      endTurnFromWire(conv, runId, end);
    });
  }
}
