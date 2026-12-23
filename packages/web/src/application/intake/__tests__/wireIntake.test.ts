/**
 * ACL 单测：7 种 wire 事件 + 流终局 → 领域意图方法
 */

import { describe, expect, it } from 'vitest';
import { Conversation } from '../../../domain/conversation';
import type { ToolCallPartSnapshot } from '../../../domain/conversation';
import { applyWireEvent, endTurnFromWire, toToolOutcome } from '../wireIntake';

function toolCallOf(conv: Conversation, index: number) {
  const part = conv
    .getSnapshot()
    .messages[index].parts.find((p): p is ToolCallPartSnapshot => p.kind === 'toolCall');
  if (!part) throw new Error('no tool call part');
  return part.toolCall;
}

/** 建立一轮并返回 runId（事件路由键） */
function startRun(conv: Conversation, text = 'hi'): string {
  return conv.beginRun(text);
}

describe('applyWireEvent', () => {
  it('todo_updated：整体替换会话清单，不进入消息流', () => {
    const conv = new Conversation();
    const runId = startRun(conv);

    applyWireEvent(conv, runId, {
      type: 'todo_updated',
      data: {
        todos: [
          { content: '读代码', status: 'completed' },
          { content: '改实现', status: 'in_progress' },
        ],
      },
    });

    expect(conv.getSnapshot().todos).toEqual([
      { content: '读代码', status: 'completed' },
      { content: '改实现', status: 'in_progress' },
    ]);
    // 清单是会话资产，不应生成消息
    expect(conv.getSnapshot().messages).toHaveLength(2);
  });

  it('text_delta：增量归并到同一文本片段', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'text_delta',
      data: { delta: '你', step: 1, attempt: 1 },
    });
    applyWireEvent(conv, runId, {
      type: 'text_delta',
      data: { delta: '好', step: 1, attempt: 1 },
    });

    expect(conv.getSnapshot().messages[1].parts).toEqual([{ kind: 'text', text: '你好' }]);
  });

  it('tool_call_delta：同 id 增量拼接，多个工具各自成卡片', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'tool_call_delta',
      data: { toolCalls: [{ id: 'a', name: 'read_file', arguments: '{"pa' }], step: 1, attempt: 1 },
    });
    applyWireEvent(conv, runId, {
      type: 'tool_call_delta',
      data: { toolCalls: [{ id: 'a', name: 'read_file', arguments: 'th":"/x"}' }], step: 1, attempt: 1 },
    });

    expect(toolCallOf(conv, 1).argumentsText).toBe('{"path":"/x"}');
    expect(toolCallOf(conv, 1).status).toBe('running');
  });

  it('tool_call_start：完整参数对象覆盖此前增量', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'tool_call_delta',
      data: { toolCalls: [{ id: 'a', name: 'read_file', arguments: '{"pa' }], step: 1, attempt: 1 },
    });
    applyWireEvent(conv, runId, {
      type: 'tool_call_start',
      data: { toolCallId: 'a', toolName: 'read_file', arguments: { path: '/x' } },
    });

    expect(toolCallOf(conv, 1).argumentsText).toBe('{\n  "path": "/x"\n}');
  });

  it('tool_call_confirm：卡片挂起并进入 awaitingConfirm', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'tool_call_confirm',
      data: { toolCallId: 'a', toolName: 'write_file', arguments: { path: '/x' } },
    });

    expect(conv.status).toBe('awaitingConfirm');
    expect(conv.pendingConfirmId).toBe('a');
    expect(toolCallOf(conv, 1).status).toBe('awaitingConfirm');
  });

  it('destructive 标记投影到卡片，「不可回滚」提示可判定', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'tool_call_confirm',
      data: { toolCallId: 'a', toolName: 'run_command', arguments: { command: 'rm -rf dist' }, destructive: true },
    });

    expect(toolCallOf(conv, 1).destructive).toBe(true);
  });

  it('普通工具不带 destructive 标记', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'tool_call_confirm',
      data: { toolCallId: 'a', toolName: 'write_file', arguments: {} },
    });

    expect(toolCallOf(conv, 1).destructive).toBeUndefined();
  });

  it('tool_call_result：按 success 收口；拒绝后的迟到结果不覆盖', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'tool_call_confirm',
      data: { toolCallId: 'a', toolName: 'write_file', arguments: {} },
    });
    conv.resolveConfirm('a', false);
    applyWireEvent(conv, runId, {
      type: 'tool_call_result',
      data: { toolCallId: 'a', toolName: 'write_file', result: { success: true, content: 'ok' } },
    });

    expect(toolCallOf(conv, 1).status).toBe('denied');
  });

  it('message_complete：收口当前消息，后续文本新开一条', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    applyWireEvent(conv, runId, {
      type: 'text_delta',
      data: { delta: '第一步', step: 1, attempt: 1 },
    });
    applyWireEvent(conv, runId, {
      type: 'message_complete',
      data: { message: { role: 'assistant', content: '第一步' }, step: 1, attempt: 1 },
    });
    applyWireEvent(conv, runId, {
      type: 'text_delta',
      data: { delta: '第二步', step: 1, attempt: 1 },
    });

    const snap = conv.getSnapshot();
    expect(snap.messages).toHaveLength(3);
    expect(snap.messages[1].streaming).toBe(false);
    expect(snap.messages[2].parts).toEqual([{ kind: 'text', text: '第二步' }]);
  });

  it('context_compact：界面不消费，状态不变', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    const before = conv.getSnapshot();
    applyWireEvent(conv, runId, { type: 'context_compact', data: { before: 10, after: 3 } });
    expect(conv.getSnapshot()).toEqual(before);
  });
});

describe('endTurnFromWire', () => {
  it('completed / finished 视为正常完成', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: { status: 'completed', steps: 1, runId: 'host-1' },
    });
    expect(conv.status).toBe('idle');
    expect(conv.getSnapshot().messages[1].error).toBeUndefined();
  });

  it('终局带回宿主 runId：消息记录宿主 id 而非前端轮次 id', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: { status: 'completed', steps: 1, runId: 'host-run-9' },
    });

    const msg = conv.getSnapshot().messages[1];
    expect(msg.runId).toBe('host-run-9');
    expect(msg.runId).not.toBe(runId);
  });

  it('业务失败映射为对应错误', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: { status: 'llmFailed', message: '上游失败', runId: 'host-1' },
    });
    expect(conv.getSnapshot().messages[1].error).toEqual({
      kind: 'llmFailed',
      message: '上游失败',
    });
  });

  it('终局证据投影到助手消息：验证记录只留命令与退出码', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: {
        status: 'completed',
        steps: 1,
        runId: 'host-1',
        verification: {
          status: 'passed',
          command: 'pnpm test',
          exitCode: 0,
          verifiedAt: 1,
          output: '全部通过',
        },
        filesChanged: true,
      },
    });

    const msg = conv.getSnapshot().messages[1];
    expect(msg.verification).toEqual({
      status: 'passed',
      command: 'pnpm test',
      exitCode: 0,
    });
    expect(msg.filesChanged).toBe(true);
  });

  it('无验证记录但改过文件：filesChanged 供「未验证」判定', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: { status: 'completed', steps: 1, runId: 'host-1', filesChanged: true },
    });

    const msg = conv.getSnapshot().messages[1];
    expect(msg.verification).toBeUndefined();
    expect(msg.filesChanged).toBe(true);
  });

  it('变更集投影到助手消息与所属轮次', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: {
        status: 'completed',
        steps: 1,
        runId: 'host-run-7',
        changeSet: { snapshotId: 'snap-1', files: ['a.ts', 'b.ts'] },
      },
    });

    const msg = conv.getSnapshot().messages[1];
    expect(msg.runId).toBe('host-run-7');
    expect(msg.changeSet).toEqual({ snapshotId: 'snap-1', files: ['a.ts', 'b.ts'] });
  });

  it('空变更集视为无变更，不提供详情入口', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'completed',
      result: {
        status: 'completed',
        steps: 1,
        runId: 'host-1',
        changeSet: { snapshotId: 'snap-1', files: [] },
      },
    });

    expect(conv.getSnapshot().messages[1].changeSet).toBeUndefined();
  });

  it('业务阻断类 RPC 失败标记为不可重试', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'failed',
      error: {
        code: 'chat.BUSY',
        message: '会话 s-1 当前状态为 awaiting_confirm，不能开始新的周转',
      },
    });

    expect(conv.getSnapshot().messages[1].error).toEqual({
      kind: 'rpcFailed',
      message: '会话 s-1 当前状态为 awaiting_confirm，不能开始新的周转',
      retryable: false,
    });
  });

  it('RPC 失败与中断分别映射为 rpcFailed / aborted', () => {
    const conv = new Conversation();
    const runId = startRun(conv);
    endTurnFromWire(conv, runId, {
      status: 'failed',
      error: { code: 'RPC_X', message: '通道断开' },
    });
    expect(conv.getSnapshot().messages[1].error).toEqual({
      kind: 'rpcFailed',
      message: '通道断开',
    });

    const conv2 = new Conversation();
    const runId2 = startRun(conv2);
    endTurnFromWire(conv2, runId2, { status: 'aborted' });
    expect(conv2.getSnapshot().messages[1].error).toEqual({ kind: 'aborted' });
  });
});

describe('toToolOutcome', () => {
  it('保留 success / content / error 三项', () => {
    expect(toToolOutcome({ success: false, content: '', error: '拒绝执行' })).toEqual({
      success: false,
      content: '',
      error: '拒绝执行',
    });
  });
});
