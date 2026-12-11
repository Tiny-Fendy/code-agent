/**
 * Message 实体单测：片段穿插顺序与收口语义
 */

import { describe, expect, it } from 'vitest';
import { Message } from '../Message';
import { ToolCallPart } from '../parts';

describe('Message', () => {
  it('连续文本增量续写同一片段', () => {
    const msg = Message.streamingAssistant();
    msg.appendText('你');
    msg.appendText('好');
    expect(msg.parts).toHaveLength(1);
    expect(msg.text).toBe('你好');
  });

  it('被工具调用打断后，后续文本新开片段（保持穿插顺序）', () => {
    const msg = Message.streamingAssistant();
    msg.appendText('先说明');
    msg.addPart(new ToolCallPart({ id: 't1', name: 'read_file' }));
    msg.appendText('继续说明');

    expect(msg.parts.map((p) => p.kind)).toEqual(['text', 'toolCall', 'text']);
    const snap = msg.toSnapshot();
    expect(snap.parts.map((p) => p.kind)).toEqual(['text', 'toolCall', 'text']);
  });

  it('findToolCall 只在本消息内查找', () => {
    const msg = Message.streamingAssistant();
    msg.addPart(new ToolCallPart({ id: 't1', name: 'read_file' }));
    expect(msg.findToolCall('t1')?.id).toBe('t1');
    expect(msg.findToolCall('t2')).toBeNull();
  });

  it('close 收口流式状态', () => {
    const msg = Message.streamingAssistant();
    expect(msg.streaming).toBe(true);
    msg.close();
    expect(msg.streaming).toBe(false);
  });

  it('用户消息携带输入文本且非流式', () => {
    const msg = Message.user('你好');
    expect(msg.text).toBe('你好');
    expect(msg.streaming).toBe(false);
  });
});
