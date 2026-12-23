/**
 * ChatSessionService 单测：I/O 编排语义
 *
 * 用假流 + 假网关替代 RPC，验证：单流不变量、停止/终局收口、
 * 确认决议必须等 rpc 成功、重试与清空。
 */

import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, SessionInfo, UserInputResponse } from '@code-agent/contracts';
import { ChatSessionService, type ChatGateway, type ChatStreamPort } from '../ChatSessionService';
import type { ChatStreamEnd } from '../intake/wireIntake';

/** 可手动推事件 / 终局 / 记录取消的假流 */
class FakeStream {
  private listeners = new Map<string, Set<(data: unknown) => void>>();
  private endListeners = new Set<(end: ChatStreamEnd) => void>();
  aborted = false;

  on(type: string, cb: (data: unknown) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
    return () => set!.delete(cb);
  }

  onEnd(cb: (end: ChatStreamEnd) => void): () => void {
    this.endListeners.add(cb);
    return () => this.endListeners.delete(cb);
  }

  abort(): void {
    this.aborted = true;
  }

  emit<T extends AgentEvent['type']>(
    type: T,
    data: Extract<AgentEvent, { type: T }>['data'],
  ): void {
    for (const cb of this.listeners.get(type) ?? []) cb(data);
  }

  finish(end: ChatStreamEnd): void {
    for (const cb of [...this.endListeners]) cb(end);
  }
}

function createHarness(sessionStatus: SessionInfo['status'] = 'idle') {
  const streams: FakeStream[] = [];
  const send = vi.fn((_text: string) => {
    const stream = new FakeStream();
    streams.push(stream);
    // 泛型方法签名在 TS 结构比较中等价但无法自证，测试假流在此断言一次
    return stream as unknown as ChatStreamPort;
  });
  const confirmTool = vi.fn(async (_toolCallId: string, _ok: boolean) => {});
  const answerUserInput = vi.fn(
    async (_toolCallId: string, _response: UserInputResponse) => {},
  );
  const sessionInfo: SessionInfo = {
    sessionId: 'web-session-1',
    status: sessionStatus,
    scope: { workspace: '/tmp/project', configSnapshot: {} },
    mode: 'build',
    todos: [],
  };
  const getSession = vi.fn(async () => sessionInfo);
  const recover = vi.fn(async () => ({ ...sessionInfo, status: 'idle' as const }));
  const getVerificationSetup = vi.fn(async () => ({
    status: 'none' as const,
    suggestions: [],
    workspace: '/tmp/project',
  }));
  const confirmVerification = vi.fn(async (command: string) => ({
    version: 1 as const,
    command,
    source: 'manual' as const,
    confirmedAt: Date.now(),
  }));

  const gateway: ChatGateway = {
    send,
    confirmTool,
    answerUserInput,
    getSession,
    setMode: vi.fn(async (mode: SessionInfo['mode']) => ({ ...sessionInfo, mode })),
    recover,
    getVerificationSetup,
    confirmVerification,
  };
  const service = new ChatSessionService(gateway);
  return {
    service,
    streams,
    send,
    confirmTool,
    answerUserInput,
    getSession,
    recover,
    getVerificationSetup,
    confirmVerification,
  };
}

describe('ChatSessionService', () => {
  it('启动时读取主进程会话信息（用于绑定 Conversation.id）', () => {
    const { getSession } = createHarness();
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it('启动时主进程仍挂起则自动恢复，随后绑定会话 id', async () => {
    const { service, recover } = createHarness('awaiting_confirm');

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recover).toHaveBeenCalledTimes(1);
    expect(service.sessionId).toBe('web-session-1');
  });

  it('启动时主进程空闲则不触发恢复', async () => {
    const { recover } = createHarness('idle');

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recover).not.toHaveBeenCalled();
  });

  it('setMode 成功后才更新领域模式', async () => {
    const { service } = createHarness('idle');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(service.getSnapshot().mode).toBe('build');

    await service.setMode('plan');

    expect(service.getSnapshot().mode).toBe('plan');
  });

  it('newSession 取消在途流、清空轮次并绑定新的会话 id', async () => {
    const { service, streams } = createHarness();
    // getSession 是异步绑定，等一拍再断言初始 id
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(service.sessionId).toBe('web-session-1');

    service.send('hi');
    expect(streams).toHaveLength(1);

    service.newSession('web-session-2');

    expect(streams[0]!.aborted).toBe(true);
    expect(service.sessionId).toBe('web-session-2');
    expect(service.getSnapshot().messages).toHaveLength(0);
  });

  it('send 建立轮次并把流事件写入聚合', () => {
    const { service, streams, send } = createHarness();
    service.send('你好');

    expect(send).toHaveBeenCalledWith('你好');
    expect(service.getSnapshot()).toMatchObject({ status: 'streaming' });
    expect(service.getSnapshot().messages).toHaveLength(2);

    streams[0].emit('text_delta', { delta: '回复', step: 1, attempt: 1 });
    expect(service.getSnapshot().messages[1].parts).toEqual([
      { kind: 'text', text: '回复' },
    ]);
  });

  it('空白输入或在途时忽略发送', () => {
    const { service, send } = createHarness();
    service.send('   ');
    expect(send).not.toHaveBeenCalled();

    service.send('第一问');
    service.send('第二问');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stop 取消句柄并即时收口为 aborted', () => {
    const { service, streams } = createHarness();
    service.send('你好');
    service.stop();

    expect(streams[0].aborted).toBe(true);
    const snap = service.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.messages[1]).toMatchObject({ streaming: false, error: { kind: 'aborted' } });
  });

  it('正常终局收口后回到 idle 且无错误', () => {
    const { service, streams } = createHarness();
    service.send('你好');
    streams[0].finish({ status: 'completed', result: { status: 'completed', steps: 1, runId: 'host-1' } });

    const snap = service.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.messages[1].error).toBeUndefined();
  });

  it('RPC 失败终局挂 rpcFailed 错误', () => {
    const { service, streams } = createHarness();
    service.send('你好');
    streams[0].finish({ status: 'failed', error: { code: 'RPC_X', message: '通道断开' } });

    const snap = service.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.messages[1].error).toEqual({ kind: 'rpcFailed', message: '通道断开' });
  });

  it('确认决议在 rpc 成功后才回填，放行回到 streaming', async () => {
    const { service, streams, confirmTool } = createHarness();
    service.send('你好');
    streams[0].emit('tool_call_confirm', {
      toolCallId: 't1',
      toolName: 'write_file',
      arguments: { path: '/a.txt' },
    });
    expect(service.getSnapshot().status).toBe('awaitingConfirm');

    await service.confirm(true);

    expect(confirmTool).toHaveBeenCalledWith('t1', true);
    const snap = service.getSnapshot();
    expect(snap.status).toBe('streaming');
    expect(snap.pendingConfirmId).toBeNull();
  });

  it('rpc 确认失败时保持挂起，允许再次决议', async () => {
    const { service, streams, confirmTool } = createHarness();
    confirmTool.mockRejectedValueOnce(new Error('通道断开'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    service.send('你好');
    streams[0].emit('tool_call_confirm', {
      toolCallId: 't1',
      toolName: 'write_file',
      arguments: {},
    });
    await service.confirm(true);

    expect(service.getSnapshot().status).toBe('awaitingConfirm');
    expect(service.getSnapshot().pendingConfirmId).toBe('t1');

    await service.confirm(true);
    expect(service.getSnapshot().status).toBe('streaming');
    errorSpy.mockRestore();
  });

  it('拒绝后卡片进入 denied 终态', async () => {
    const { service, streams } = createHarness();
    service.send('你好');
    streams[0].emit('tool_call_confirm', {
      toolCallId: 't1',
      toolName: 'write_file',
      arguments: {},
    });
    await service.confirm(false);

    const part = service.getSnapshot().messages[1].parts[0];
    expect(part).toMatchObject({ kind: 'toolCall', toolCall: { status: 'denied' } });
  });

  it('ask_user 的 tool_call_start 让会话停在等待回答', () => {
    const { service, streams } = createHarness();
    service.send('帮我选');
    streams[0].emit('tool_call_start', {
      toolCallId: 'ask-1',
      toolName: 'ask_user',
      arguments: { question: '选哪个？', options: [{ label: 'A' }] },
    });

    const snap = service.getSnapshot();
    expect(snap.status).toBe('awaitingInput');
    expect(snap.pendingAskId).toBe('ask-1');
    expect(snap.messages[1].parts[0]).toMatchObject({
      kind: 'toolCall',
      toolCall: { status: 'awaitingInput' },
    });
  });

  it('回答在 rpc 成功后才回填，随后回到 streaming', async () => {
    const { service, streams, answerUserInput } = createHarness();
    service.send('帮我选');
    streams[0].emit('tool_call_start', {
      toolCallId: 'ask-1',
      toolName: 'ask_user',
      arguments: { question: '选哪个？' },
    });

    await service.answerUser('ask-1', { text: '自由回答' });

    expect(answerUserInput).toHaveBeenCalledWith('ask-1', { text: '自由回答' });
    const snap = service.getSnapshot();
    expect(snap.status).toBe('streaming');
    expect(snap.pendingAskId).toBeNull();
    expect(snap.messages[1].parts[0]).toMatchObject({
      kind: 'toolCall',
      toolCall: { status: 'running' },
    });
  });

  it('rpc 回答失败时保持挂起，允许再次提交', async () => {
    const { service, streams, answerUserInput } = createHarness();
    answerUserInput.mockRejectedValueOnce(new Error('通道断开'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    service.send('帮我选');
    streams[0].emit('tool_call_start', {
      toolCallId: 'ask-1',
      toolName: 'ask_user',
      arguments: { question: '选哪个？' },
    });

    await service.answerUser('ask-1', { selected: ['A'] });
    expect(service.getSnapshot()).toMatchObject({
      status: 'awaitingInput',
      pendingAskId: 'ask-1',
    });

    await service.answerUser('ask-1', { selected: ['A'] });
    expect(service.getSnapshot().status).toBe('streaming');
    errorSpy.mockRestore();
  });

  it('非挂起 id 的回答被忽略，不会发 rpc', async () => {
    const { service, answerUserInput } = createHarness();
    service.send('帮我选');

    await service.answerUser('ghost', { text: 'x' });

    expect(answerUserInput).not.toHaveBeenCalled();
    expect(service.getSnapshot().status).toBe('streaming');
  });

  it('停止轮次后等待回答的面板随之关闭', () => {
    const { service, streams } = createHarness();
    service.send('帮我选');
    streams[0].emit('tool_call_start', {
      toolCallId: 'ask-1',
      toolName: 'ask_user',
      arguments: { question: '选哪个？' },
    });
    expect(service.getSnapshot().status).toBe('awaitingInput');

    service.stop();

    const snap = service.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.pendingAskId).toBeNull();
    expect(snap.messages[1].parts[0]).toMatchObject({
      kind: 'toolCall',
      toolCall: {
        status: 'failed',
        result: { success: false, content: '', error: '会话已中止，问题未作答' },
      },
    });
  });

  it('连续两次确认中断：新一轮的确认卡片独立，历史卡片不再被更新', () => {
    const { service, streams } = createHarness();
    const confirmEvent = {
      toolCallId: 'call_confirm_abort',
      toolName: 'run_command',
      arguments: { command: 'echo should-not-run' },
    };
    const deltaEvent = {
      toolCalls: [{ id: 'call_confirm_abort', name: 'run_command', arguments: '{"comm' }],
      step: 1,
      attempt: 1,
    };

    service.send('确认中中断');
    streams[0].emit('tool_call_delta', deltaEvent);
    streams[0].emit('tool_call_confirm', confirmEvent);
    service.stop();
    const oldMessage = service.getSnapshot().messages[1];

    service.send('确认中中断');
    streams[1].emit('tool_call_delta', deltaEvent);
    streams[1].emit('tool_call_confirm', confirmEvent);

    const snap = service.getSnapshot();
    // 第二轮建立自己的卡片并挂起
    expect(snap.status).toBe('awaitingConfirm');
    expect(snap.pendingConfirmId).toBe('call_confirm_abort');
    expect(snap.messages[3].parts[0]).toMatchObject({
      kind: 'toolCall',
      toolCall: { id: 'call_confirm_abort', status: 'awaitingConfirm' },
    });
    // 历史卡片自收口后引用都不再变化
    expect(snap.messages[1]).toBe(oldMessage);
  });

  it('旧流的迟到事件不会写入新一轮，也不会收口新一轮', () => {
    const { service, streams } = createHarness();
    service.send('第一问');
    streams[0].emit('tool_call_confirm', {
      toolCallId: 't1',
      toolName: 'write_file',
      arguments: {},
    });
    service.stop();

    service.send('第二问');
    // 旧流迟到：文本、消息收口、流终局
    streams[0].emit('text_delta', { delta: '迟到文本', step: 1, attempt: 1 });
    streams[0].emit('message_complete', {
      message: { role: 'assistant', content: '迟到文本' },
      step: 1,
      attempt: 1,
    });
    streams[0].finish({ status: 'completed', result: { status: 'completed', steps: 1, runId: 'host-1' } });

    const snap = service.getSnapshot();
    expect(snap.status).toBe('streaming');
    expect(snap.messages).toHaveLength(4);
    expect(snap.messages[2].parts).toEqual([{ kind: 'text', text: '第二问' }]);
    expect(snap.messages[3]).toMatchObject({ role: 'assistant', streaming: true, parts: [] });
  });

  it('retry 重发最后一轮用户输入', () => {
    const { service, streams, send } = createHarness();
    service.send('第一问');
    streams[0].finish({ status: 'completed', result: { status: 'llmFailed', message: '失败', runId: 'host-1' } });

    service.retry();

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('第一问');
    expect(service.getSnapshot().status).toBe('streaming');
  });

  it('clear 取消在途流并清空会话', () => {
    const { service, streams } = createHarness();
    service.send('你好');
    service.clear();

    expect(streams[0].aborted).toBe(true);
    const snap = service.getSnapshot();
    expect(snap.messages).toHaveLength(0);
    expect(snap.status).toBe('idle');
  });

  it('聚合变更通过 subscribe 通知订阅者', () => {
    const { service } = createHarness();
    const listener = vi.fn();
    const off = service.subscribe(listener);
    service.send('你好');
    expect(listener).toHaveBeenCalled();

    off();
    service.getSnapshot();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
