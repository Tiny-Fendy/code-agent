import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../events.js';
import { normalizeDanglingToolCalls } from '../normalizeDanglingToolCalls.js';

const assistantWithCalls = (
  ...ids: Array<[id: string, name: string]>
): ChatMessage => ({
  role: 'assistant',
  content: '',
  toolCalls: ids.map(([id, name]) => ({ id, name, arguments: {} })),
});

describe('normalizeDanglingToolCalls', () => {
  it('配对完整的历史原样返回，不产生补齐', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      assistantWithCalls(['tc-1', 'read_file']),
      { role: 'tool', content: 'ok', toolCallId: 'tc-1', name: 'read_file' },
      { role: 'assistant', content: 'done' },
    ];

    const result = normalizeDanglingToolCalls(messages);
    expect(result.filled).toEqual([]);
    expect(result.messages).toEqual(messages);
  });

  it('缺失的 tool 消息补在该组末尾，且标记未执行', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      assistantWithCalls(['tc-1', 'read_file'], ['tc-2', 'write_file']),
      { role: 'tool', content: 'ok', toolCallId: 'tc-1', name: 'read_file' },
      { role: 'assistant', content: '继续' },
    ];

    const result = normalizeDanglingToolCalls(messages);
    expect(result.filled).toEqual([{ toolCallId: 'tc-2', toolName: 'write_file' }]);
    expect(result.messages).toHaveLength(5);
    expect(result.messages[2]).toMatchObject({ role: 'tool', toolCallId: 'tc-1' });
    expect(result.messages[3]).toMatchObject({
      role: 'tool',
      toolCallId: 'tc-2',
      name: 'write_file',
    });
    expect(result.messages[3].content).toContain('未实际执行');
    expect(result.messages[4]).toMatchObject({ role: 'assistant', content: '继续' });
  });

  it('完全没有 tool 消息时，补齐紧跟 assistant', () => {
    const messages: ChatMessage[] = [
      assistantWithCalls(['tc-1', 'run_command']),
      { role: 'user', content: '下一步' },
    ];

    const result = normalizeDanglingToolCalls(messages);
    expect(result.messages.map((message) => message.role)).toEqual([
      'assistant',
      'tool',
      'user',
    ]);
    expect(result.messages[1].toolCallId).toBe('tc-1');
  });

  it('不修改入参（纯函数）', () => {
    const messages: ChatMessage[] = [assistantWithCalls(['tc-1', 'read_file'])];
    const snapshot = JSON.parse(JSON.stringify(messages));

    normalizeDanglingToolCalls(messages);
    expect(messages).toEqual(snapshot);
    expect(messages).toHaveLength(1);
  });

  it('多组 assistant 各自补齐，互不串台', () => {
    const messages: ChatMessage[] = [
      assistantWithCalls(['tc-1', 'read_file']),
      { role: 'assistant', content: '中间文本' },
      assistantWithCalls(['tc-2', 'list_dir']),
      { role: 'tool', content: 'ok', toolCallId: 'tc-2', name: 'list_dir' },
    ];

    const result = normalizeDanglingToolCalls(messages);
    expect(result.filled).toEqual([{ toolCallId: 'tc-1', toolName: 'read_file' }]);
    expect(result.messages.map((message) => message.role)).toEqual([
      'assistant',
      'tool',
      'assistant',
      'assistant',
      'tool',
    ]);
  });
});
