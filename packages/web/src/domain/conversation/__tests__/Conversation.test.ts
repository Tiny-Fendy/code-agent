/**
 * Conversation 聚合根单测：轮次生命周期、轮次内定位、快照与订阅
 */

import { describe, expect, it, vi } from 'vitest';
import { Conversation } from '../Conversation';
import type { ToolCallPartSnapshot } from '../snapshot';

/** 取出快照中第 index 条消息的首个工具卡片 */
function toolCallOf(conv: Conversation, index: number, toolIndex = 0) {
  const part = conv.getSnapshot().messages[index].parts.filter(
    (p): p is ToolCallPartSnapshot => p.kind === 'toolCall',
  )[toolIndex];
  return part.toolCall;
}

describe('Conversation', () => {
  it('beginRun 追加一条用户消息与一条空助手消息，并返回 runId', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('你好');
    expect(runId).toBeTruthy();

    const snap = conv.getSnapshot();
    expect(snap.messages).toHaveLength(2);
    expect(snap.messages[0]).toMatchObject({ role: 'user', streaming: false });
    expect(snap.messages[0].parts).toEqual([{ kind: 'text', text: '你好' }]);
    expect(snap.messages[1]).toMatchObject({ role: 'assistant', streaming: true });
    expect(snap.messages[1].parts).toEqual([]);
    expect(snap.status).toBe('streaming');
  });

  it('首轮前可绑定真实 sessionId，轮次开始后拒绝变更', () => {
    const conv = new Conversation();
    const listener = vi.fn();
    conv.subscribe(listener);

    expect(conv.id).toBe('default');
    conv.bindSessionId('s-real');
    expect(conv.id).toBe('s-real');
    expect(listener).toHaveBeenCalledTimes(1);

    conv.beginRun('hi');
    conv.bindSessionId('s-other');
    expect(conv.id).toBe('s-real');
  });

  it('空会话处于 idle，结束一轮后回到 idle', () => {
    const conv = new Conversation();
    expect(conv.getSnapshot()).toMatchObject({ status: 'idle', pendingConfirmId: null });

    const runId = conv.beginRun('hi');
    conv.endRun(runId, { kind: 'done' });
    expect(conv.getSnapshot().status).toBe('idle');
  });

  it('有在途轮次时重复 beginRun 抛错', () => {
    const conv = new Conversation();
    conv.beginRun('第一轮');
    expect(() => conv.beginRun('第二轮')).toThrow('已有在途轮次');
  });

  it('连续文本增量归并到同一个文本片段', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.appendText(runId, '你');
    conv.appendText(runId, '好');

    const assistant = conv.getSnapshot().messages[1];
    expect(assistant.parts).toHaveLength(1);
    expect(assistant.parts[0]).toEqual({ kind: 'text', text: '你好' });
  });

  it('closeMessage 后再来文本会在同轮新开一条助手消息', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.appendText(runId, '第一步');
    conv.closeMessage(runId);
    conv.appendText(runId, '第二步');

    const snap = conv.getSnapshot();
    expect(snap.messages).toHaveLength(3);
    expect(snap.messages[1]).toMatchObject({ role: 'assistant', streaming: false });
    expect(snap.messages[2]).toMatchObject({ role: 'assistant', streaming: true });
    expect(snap.messages[2].parts).toEqual([{ kind: 'text', text: '第二步' }]);
  });

  it('已收口消息里的工具卡片仍能收到迟到结果', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.appendToolCallArguments(runId, 't1', 'read_file', '{"path":');
    conv.closeMessage(runId);
    conv.appendToolCallArguments(runId, 't1', 'read_file', '"/a.txt"}');

    expect(toolCallOf(conv, 1).argumentsText).toBe('{"path":"/a.txt"}');
    expect(toolCallOf(conv, 1).status).toBe('running');

    conv.completeToolCall(runId, 't1', { success: true, content: 'ok' });
    expect(toolCallOf(conv, 1)).toMatchObject({
      status: 'success',
      result: { success: true, content: 'ok' },
    });
    // 迟到结果落在原先那条消息上，不会另建消息
    expect(conv.getSnapshot().messages).toHaveLength(2);
  });

  it('pendingConfirmId 由活动轮次的挂起卡片派生，放行后回到 running', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.awaitToolConfirm(runId, 't1', 'write_file', '{"path":"/a.txt"}');

    expect(conv.pendingConfirmId).toBe('t1');
    expect(conv.status).toBe('awaitingConfirm');
    conv.resolveConfirm('t1', true);
    expect(conv.pendingConfirmId).toBeNull();
    expect(conv.status).toBe('streaming');
    expect(toolCallOf(conv, 1).status).toBe('running');
  });

  it('用户拒绝后卡片进入 denied 终态', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.awaitToolConfirm(runId, 't1', 'write_file', '{}');

    conv.resolveConfirm('t1', false);
    expect(toolCallOf(conv, 1).status).toBe('denied');
    expect(conv.pendingConfirmId).toBeNull();
  });

  it('决议 id 不匹配时静默忽略，不改变任何挂起态', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.awaitToolConfirm(runId, 't1', 'write_file', '{}');

    conv.resolveConfirm('t2', true);
    expect(conv.pendingConfirmId).toBe('t1');
    expect(toolCallOf(conv, 1).status).toBe('awaitingConfirm');
  });

  it('endRun 失败时挂载错误并结束流式状态', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.awaitToolConfirm(runId, 't1', 'write_file', '{}');
    conv.appendText(runId, '回答');
    conv.endRun(runId, { kind: 'llmFailed', message: '模型调用失败' });

    const snap = conv.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.pendingConfirmId).toBeNull();
    const assistant = snap.messages[1];
    expect(assistant.streaming).toBe(false);
    expect(assistant.error).toEqual({ kind: 'llmFailed', message: '模型调用失败' });
  });

  it('endRun 正常完成不挂载错误', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    conv.appendText(runId, '回答');
    conv.endRun(runId, { kind: 'done' });

    const snap = conv.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.messages[1].error).toBeUndefined();
    expect(snap.messages[1].streaming).toBe(false);
  });

  it('retryTarget 返回最后一轮的用户输入', () => {
    const conv = new Conversation();
    expect(conv.retryTarget).toBeNull();

    const first = conv.beginRun('第一问');
    conv.endRun(first, { kind: 'done' });
    expect(conv.retryTarget).toBe('第一问');

    conv.beginRun('第二问');
    expect(conv.retryTarget).toBe('第二问');
  });

  it('跨轮复用同一 toolCallId：事件只作用于本轮，不触碰历史卡片', () => {
    const conv = new Conversation();

    const run1 = conv.beginRun('确认中中断');
    conv.awaitToolConfirm(run1, 'call_confirm_abort', 'run_command', '{"command":"echo"}');
    expect(conv.pendingConfirmId).toBe('call_confirm_abort');
    conv.endRun(run1, { kind: 'aborted' });
    const oldCard = toolCallOf(conv, 1);

    const run2 = conv.beginRun('确认中中断');
    conv.appendToolCallArguments(run2, 'call_confirm_abort', 'run_command', '{"command":');
    conv.appendToolCallArguments(run2, 'call_confirm_abort', 'run_command', '"echo"}');
    conv.awaitToolConfirm(run2, 'call_confirm_abort', 'run_command', '{"command":"echo"}');

    // 新一轮拿到自己的卡片并处于挂起态
    expect(conv.pendingConfirmId).toBe('call_confirm_abort');
    expect(conv.status).toBe('awaitingConfirm');
    expect(toolCallOf(conv, 3)).toMatchObject({
      argumentsText: '{"command":"echo"}',
      status: 'awaitingConfirm',
    });
    // 历史卡片保持收口时的形状，参数不再增长
    expect(toolCallOf(conv, 1)).toEqual(oldCard);
  });

  it('旧流的迟到事件不会写入新一轮', () => {
    const conv = new Conversation();
    const run1 = conv.beginRun('第一问');
    conv.awaitToolConfirm(run1, 't1', 'write_file', '{}');
    conv.endRun(run1, { kind: 'aborted' });

    const run2 = conv.beginRun('第二问');
    // 旧轮 run1 的迟到文本 / 收口
    conv.appendText(run1, '迟到文本');
    conv.closeMessage(run1);
    conv.endRun(run1, { kind: 'done' });

    expect(conv.status).toBe('streaming');
    expect(conv.getSnapshot().messages[3]).toMatchObject({
      role: 'assistant',
      streaming: true,
      parts: [],
    });
    expect(conv.pendingConfirmId).toBeNull();

    // 新一轮自己的事件照常生效
    conv.appendText(run2, '正常输出');
    expect(conv.getSnapshot().messages[3].parts).toEqual([{ kind: 'text', text: '正常输出' }]);
  });

  it('无活动轮次时迟到的文本增量被安全忽略', () => {
    const conv = new Conversation();
    expect(() => conv.appendText('ghost-run', '迟到')).not.toThrow();
    expect(conv.getSnapshot().messages).toHaveLength(0);
  });

  it('快照按消息级缓存：未变更消息复用旧引用，变更消息换新引用', () => {
    const conv = new Conversation();
    const runId = conv.beginRun('hi');
    const first = conv.getSnapshot();

    conv.appendText(runId, '回答');
    const second = conv.getSnapshot();

    expect(second.messages[0]).toBe(first.messages[0]);
    expect(second.messages[1]).not.toBe(first.messages[1]);
  });

  it('项目记忆超长标记进入快照，清空会话后复位', () => {
    const conv = new Conversation();
    expect(conv.getSnapshot().projectMemoryOversized).toBe(false);

    conv.setProjectMemoryOversized(true);
    expect(conv.getSnapshot().projectMemoryOversized).toBe(true);

    conv.clear();
    expect(conv.getSnapshot().projectMemoryOversized).toBe(false);
  });

  it('subscribe 在每次变更后通知，取消订阅后不再通知', () => {
    const conv = new Conversation();
    const listener = vi.fn();
    const unsubscribe = conv.subscribe(listener);

    const runId = conv.beginRun('hi');
    conv.appendText(runId, '回答');
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    conv.endRun(runId, { kind: 'done' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
