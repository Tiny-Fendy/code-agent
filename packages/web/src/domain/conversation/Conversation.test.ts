/**
 * Conversation 聚合根单测：轮次生命周期、跨消息定位、快照与订阅
 */

import { describe, expect, it, vi } from 'vitest';
import { Conversation } from './Conversation';
import type { ToolCallPartSnapshot } from './snapshot';

/** 取出快照中第 index 条消息的首个工具卡片 */
function toolCallOf(conv: Conversation, index: number, toolIndex = 0) {
  const part = conv.getSnapshot().messages[index].parts.filter(
    (p): p is ToolCallPartSnapshot => p.kind === 'toolCall',
  )[toolIndex];
  return part.toolCall;
}

describe('Conversation', () => {
  it('beginTurn 追加一条用户消息与一条空助手消息', () => {
    const conv = new Conversation();
    conv.beginTurn('你好');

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

    conv.beginTurn('hi');
    conv.bindSessionId('s-other');
    expect(conv.id).toBe('s-real');
  });

  it('空会话处于 idle，结束一轮后回到 idle', () => {
    const conv = new Conversation();
    expect(conv.getSnapshot()).toMatchObject({ status: 'idle', pendingConfirmId: null });

    conv.beginTurn('hi');
    conv.endTurn({ kind: 'done' });
    expect(conv.getSnapshot().status).toBe('idle');
  });

  it('有在途轮次时重复 beginTurn 抛错', () => {
    const conv = new Conversation();
    conv.beginTurn('第一轮');
    expect(() => conv.beginTurn('第二轮')).toThrow('已有在途轮次');
  });

  it('连续文本增量归并到同一个文本片段', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.appendText('你');
    conv.appendText('好');

    const assistant = conv.getSnapshot().messages[1];
    expect(assistant.parts).toHaveLength(1);
    expect(assistant.parts[0]).toEqual({ kind: 'text', text: '你好' });
  });

  it('closeMessage 后再来文本会在同轮新开一条助手消息', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.appendText('第一步');
    conv.closeMessage();
    conv.appendText('第二步');

    const snap = conv.getSnapshot();
    expect(snap.messages).toHaveLength(3);
    expect(snap.messages[1]).toMatchObject({ role: 'assistant', streaming: false });
    expect(snap.messages[2]).toMatchObject({ role: 'assistant', streaming: true });
    expect(snap.messages[2].parts).toEqual([{ kind: 'text', text: '第二步' }]);
  });

  it('已收口消息里的工具卡片仍能收到迟到结果', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.appendToolCallArguments('t1', 'read_file', '{"path":');
    conv.closeMessage();
    conv.appendToolCallArguments('t1', 'read_file', '"/a.txt"}');

    expect(toolCallOf(conv, 1).argumentsText).toBe('{"path":"/a.txt"}');
    expect(toolCallOf(conv, 1).status).toBe('running');

    conv.completeToolCall('t1', { success: true, content: 'ok' });
    expect(toolCallOf(conv, 1)).toMatchObject({
      status: 'success',
      result: { success: true, content: 'ok' },
    });
    // 迟到结果落在原先那条消息上，不会另建消息
    expect(conv.getSnapshot().messages).toHaveLength(2);
  });

  it('pendingConfirmId 由活动轮次的挂起卡片派生，放行后回到 running', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.awaitToolConfirm('t1', 'write_file', '{"path":"/a.txt"}');

    expect(conv.pendingConfirmId).toBe('t1');
    expect(conv.status).toBe('awaitingConfirm');
    conv.resolveConfirm('t1', true);
    expect(conv.pendingConfirmId).toBeNull();
    expect(conv.status).toBe('streaming');
    expect(toolCallOf(conv, 1).status).toBe('running');
  });

  it('用户拒绝后卡片进入 denied 终态', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.awaitToolConfirm('t1', 'write_file', '{}');

    conv.resolveConfirm('t1', false);
    expect(toolCallOf(conv, 1).status).toBe('denied');
    expect(conv.pendingConfirmId).toBeNull();
  });

  it('决议 id 不匹配时静默忽略，不改变任何挂起态', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.awaitToolConfirm('t1', 'write_file', '{}');

    conv.resolveConfirm('t2', true);
    expect(conv.pendingConfirmId).toBe('t1');
    expect(toolCallOf(conv, 1).status).toBe('awaitingConfirm');
  });

  it('endTurn 失败时挂载错误并结束流式状态', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.awaitToolConfirm('t1', 'write_file', '{}');
    conv.appendText('回答');
    conv.endTurn({ kind: 'llmFailed', message: '模型调用失败' });

    const snap = conv.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.pendingConfirmId).toBeNull();
    const assistant = snap.messages[1];
    expect(assistant.streaming).toBe(false);
    expect(assistant.error).toEqual({ kind: 'llmFailed', message: '模型调用失败' });
  });

  it('endTurn 正常完成不挂载错误', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    conv.appendText('回答');
    conv.endTurn({ kind: 'done' });

    const snap = conv.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.messages[1].error).toBeUndefined();
    expect(snap.messages[1].streaming).toBe(false);
  });

  it('retryTarget 返回最后一轮的用户输入', () => {
    const conv = new Conversation();
    expect(conv.retryTarget).toBeNull();

    conv.beginTurn('第一问');
    conv.endTurn({ kind: 'done' });
    expect(conv.retryTarget).toBe('第一问');

    conv.beginTurn('第二问');
    expect(conv.retryTarget).toBe('第二问');
  });

  it('无活动轮次时迟到的文本增量被安全忽略', () => {
    const conv = new Conversation();
    expect(() => conv.appendText('迟到')).not.toThrow();
    expect(conv.getSnapshot().messages).toHaveLength(0);
  });

  it('快照按消息级缓存：未变更消息复用旧引用，变更消息换新引用', () => {
    const conv = new Conversation();
    conv.beginTurn('hi');
    const first = conv.getSnapshot();

    conv.appendText('回答');
    const second = conv.getSnapshot();

    expect(second.messages[0]).toBe(first.messages[0]);
    expect(second.messages[1]).not.toBe(first.messages[1]);
  });

  it('subscribe 在每次变更后通知，取消订阅后不再通知', () => {
    const conv = new Conversation();
    const listener = vi.fn();
    const unsubscribe = conv.subscribe(listener);

    conv.beginTurn('hi');
    conv.appendText('回答');
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    conv.endTurn({ kind: 'done' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
