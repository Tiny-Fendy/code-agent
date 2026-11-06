/**
 * ChatSessionService 单测：I/O 编排语义
 *
 * 用假流 + 假网关替代 RPC，验证：单流不变量、停止/终局收口、
 * 确认决议必须等 rpc 成功、重试与清空。
 */

import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@code-agent/contracts';
import { ChatSessionService, type ChatGateway, type ChatStreamPort } from './ChatSessionService';
import type { ChatStreamEnd } from './intake/wireIntake';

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

function createHarness() {
  const streams: FakeStream[] = [];
  const send = vi.fn((_text: string) => {
    const stream = new FakeStream();
    streams.push(stream);
    // 泛型方法签名在 TS 结构比较中等价但无法自证，测试假流在此断言一次
    return stream as unknown as ChatStreamPort;
  });
  const confirmTool = vi.fn(async (_toolCallId: string, _ok: boolean) => {});
  const getSession = vi.fn(async () => ({
    sessionId: 'web-session-1',
    status: 'idle' as const,
    scope: { workspace: '/tmp/project', configSnapshot: {} },
  }));

  const gateway: ChatGateway = { send, confirmTool, getSession };
  const service = new ChatSessionService(gateway);
  return { service, streams, send, confirmTool, getSession };
}

describe('ChatSessionService', () => {
  it('启动时读取主进程会话信息（用于绑定 Conversation.id）', () => {
    const { getSession } = createHarness();
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it('send 建立轮次并把流事件写入聚合', () => {
    const { service, streams, send } = createHarness();
    service.send('你好');

    expect(send).toHaveBeenCalledWith('你好');
    expect(service.getSnapshot()).toMatchObject({ status: 'streaming' });
    expect(service.getSnapshot().messages).toHaveLength(2);

    streams[0].emit('text_delta', { delta: '回复' });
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
    streams[0].finish({ status: 'completed', result: { status: 'completed', steps: 1 } });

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

  it('retry 重发最后一轮用户输入', () => {
    const { service, streams, send } = createHarness();
    service.send('第一问');
    streams[0].finish({ status: 'completed', result: { status: 'llmFailed', message: '失败' } });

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
