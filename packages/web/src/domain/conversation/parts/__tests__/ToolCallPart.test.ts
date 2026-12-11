/**
 * ToolCallPart 状态机单测
 *
 * 纯领域对象，零 mock：只验证状态转移与不变量。
 */

import { describe, expect, it } from 'vitest';
import { ToolCallPart } from '../ToolCallPart';

function makePart() {
  return new ToolCallPart({ id: 't1', name: 'read_file' });
}

describe('ToolCallPart', () => {
  it('delta 增量拼接参数', () => {
    const part = makePart();
    part.appendArguments('{"path"');
    part.appendArguments(':"a.txt"}');
    expect(part.argumentsText).toBe('{"path":"a.txt"}');
    expect(part.status).toBe('running');
  });

  it('open 以完整参数覆盖增量拼接结果', () => {
    const part = makePart();
    part.appendArguments('{"path"');
    part.open('read_file', '{\n  "path": "a.txt"\n}');
    expect(part.argumentsText).toBe('{\n  "path": "a.txt"\n}');
    expect(part.status).toBe('running');
  });

  it('awaitConfirm 置为等待确认', () => {
    const part = makePart();
    part.awaitConfirm('danger_tool', '{}');
    expect(part.status).toBe('awaitingConfirm');
    expect(part.isAwaitingConfirm).toBe(true);
  });

  it('result 成功/失败分别落到 success / failed', () => {
    const okPart = makePart();
    okPart.complete({ success: true, content: 'ok' });
    expect(okPart.status).toBe('success');
    expect(okPart.result?.content).toBe('ok');

    const failPart = makePart();
    failPart.complete({ success: false, content: '', error: 'boom' });
    expect(failPart.status).toBe('failed');
    expect(failPart.result?.error).toBe('boom');
  });

  it('denied 是终态，迟到的 result 不得覆盖', () => {
    const part = makePart();
    part.awaitConfirm('danger_tool', '{}');
    part.resolveConfirm(false);
    part.complete({ success: true, content: 'late' });
    expect(part.status).toBe('denied');
    expect(part.result).toBeUndefined();
  });

  it('resolveConfirm 只对 awaitingConfirm 生效', () => {
    const running = makePart();
    running.resolveConfirm(false);
    expect(running.status).toBe('running');

    const success = makePart();
    success.complete({ success: true, content: 'ok' });
    success.resolveConfirm(false);
    expect(success.status).toBe('success');
  });

  it('放行后回到 running', () => {
    const part = makePart();
    part.awaitConfirm('danger_tool', '{}');
    part.resolveConfirm(true);
    expect(part.status).toBe('running');
  });

  it('toSnapshot 输出只读投影并携带结果', () => {
    const part = makePart();
    part.open('read_file', '{}');
    part.complete({ success: true, content: 'ok' });
    const snap = part.toSnapshot();
    expect(snap.kind).toBe('toolCall');
    if (snap.kind === 'toolCall') {
      expect(snap.toolCall.status).toBe('success');
      expect(snap.toolCall.result?.content).toBe('ok');
    }
  });
});
