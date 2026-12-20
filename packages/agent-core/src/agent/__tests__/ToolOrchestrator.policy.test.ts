/**
 * ToolPolicy 消费：allow 跳过确认、ask 走确认、deny 直接拒绝、异常 fail-closed
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolOrchestrator } from '../ToolOrchestrator.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { ContextManager } from '../../context/ContextManager.js';
import { NullLogger } from '../../logging/NullLogger.js';
import { BaseTool } from '../../tools/base.js';
import type { ToolPolicy } from '../../tools/policy.js';
import type { AgentEvent, ToolResult } from '../../types.js';

/** 需要确认的假工具：用于观察确认事件是否出现 */
class ConfirmableTool extends BaseTool {
  name = 'confirm_tool';
  description = 'test';
  parameters = { type: 'object', properties: {} } as never;
  requiresConfirmation = true;
  readOnly = false;
  destructive = false;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 10_000;
  truncate: 'head' | 'tail' = 'head';

  protected async run(): Promise<ToolResult> {
    return this.success('ok');
  }
}

async function drive(policy?: ToolPolicy) {
  const sandbox = mkdtempSync(join(tmpdir(), 'tool-policy-test-'));
  const onConfirm = vi.fn(async () => true);
  try {
    const toolManager = new ToolManager(sandbox);
    toolManager.register(new ConfirmableTool());
    const orchestrator = new ToolOrchestrator({
      toolManager,
      contextManager: new ContextManager(),
      logger: new NullLogger(),
      isAborted: () => false,
      getSignal: () => undefined,
      onConfirm,
      toolPolicy: policy,
      getToolContext: () => ({ projectPath: sandbox }),
    });

    const gen = orchestrator.execute({ id: 'tc-1', name: 'confirm_tool', arguments: {} }, 1, new Set());
    const events: AgentEvent[] = [];
    let next = await gen.next();
    while (!next.done) {
      events.push(next.value as AgentEvent);
      next = await gen.next();
    }
    return { events, onConfirm };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const findEvent = (events: AgentEvent[], type: AgentEvent['type']) =>
  events.find((event) => event.type === type);

/** 从 tool_call_result 事件里取出工具结果 */
const resultOf = (events: AgentEvent[]): ToolResult | undefined =>
  (findEvent(events, 'tool_call_result')?.data as { result?: ToolResult } | undefined)?.result;

describe('ToolOrchestrator 权限策略', () => {
  it('allow：跳过确认，不产生确认事件，工具照常执行', async () => {
    const { events, onConfirm } = await drive({ decide: () => 'allow' });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(findEvent(events, 'tool_call_confirm')).toBeUndefined();
    expect(findEvent(events, 'tool_call_start')).toBeDefined();
    expect(resultOf(events)).toMatchObject({ success: true });
  });

  it('ask：按元数据走确认，确认回调被调用一次', async () => {
    const { events, onConfirm } = await drive({ decide: () => 'ask' });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(findEvent(events, 'tool_call_confirm')).toBeDefined();
  });

  it('deny：不发确认、不开始执行，直接回填策略拒绝结果', async () => {
    const { events, onConfirm } = await drive({ decide: () => 'deny' });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(findEvent(events, 'tool_call_confirm')).toBeUndefined();
    expect(findEvent(events, 'tool_call_start')).toBeUndefined();
    expect(resultOf(events)).toMatchObject({ success: false });
    expect(String(resultOf(events)?.error)).toContain('权限策略');
  });

  it('策略抛异常按 deny 处理（fail-closed）', async () => {
    const { events, onConfirm } = await drive({
      decide: () => {
        throw new Error('policy down');
      },
    });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(resultOf(events)).toMatchObject({ success: false });
    expect(String(resultOf(events)?.error)).toContain('权限策略');
  });

  it('执行前带 call 再判一次：可见性放行但执行时可收紧', async () => {
    const { events } = await drive({
      decide: (_tool, call) => (call ? 'deny' : 'allow'),
    });

    expect(findEvent(events, 'tool_call_start')).toBeUndefined();
    expect(resultOf(events)).toMatchObject({ success: false });
  });
});
