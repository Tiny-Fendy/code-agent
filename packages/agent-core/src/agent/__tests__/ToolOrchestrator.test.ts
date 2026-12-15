/**
 * abortMode 元数据消费：'self' 工具的结果不被通用中断文案覆盖
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolOrchestrator } from '../ToolOrchestrator.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { ContextManager } from '../../context/ContextManager.js';
import { NullLogger } from '../../logging/NullLogger.js';
import { BaseTool } from '../../tools/base.js';
import type { AgentEvent, ToolContext, ToolResult } from '../../types.js';

/** 收到取消信号后返回精确文案的假工具：模拟自身处理取消语义的工具 */
class SignalAwaitingTool extends BaseTool {
  name = 'signal_tool';
  description = 'test';
  parameters = { type: 'object', properties: {} } as any;
  requiresConfirmation = false;
  readOnly = true;
  destructive = false;
  network = false;
  abortMode: 'race' | 'self';
  maxResultSizeChars = 100_000;
  truncate: 'head' | 'tail' = 'head';

  constructor(abortMode: 'race' | 'self') {
    super();
    this.abortMode = abortMode;
  }

  protected async run(_params: any, context: ToolContext): Promise<ToolResult> {
    await new Promise<void>((resolve) => {
      if (context.signal?.aborted) {
        resolve();
        return;
      }
      context.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    return this.success('自身中断结果：用户交互已被中断');
  }
}

/** 驱动 ToolOrchestrator 执行一次工具调用并在执行中触发取消 */
async function driveWithAbort(abortMode: 'race' | 'self') {
  const sandbox = mkdtempSync(join(tmpdir(), 'tool-orchestrator-test-'));
  try {
    const toolManager = new ToolManager(sandbox);
    toolManager.register(new SignalAwaitingTool(abortMode));
    const controller = new AbortController();

    const orchestrator = new ToolOrchestrator({
      toolManager,
      contextManager: new ContextManager(),
      logger: new NullLogger(),
      isAborted: () => controller.signal.aborted,
      getSignal: () => controller.signal,
      getToolContext: () => ({ projectPath: sandbox, signal: controller.signal }),
    });

    const gen = orchestrator.execute(
      { id: `tc-${abortMode}`, name: 'signal_tool', arguments: {} },
      1,
      new Set(),
    );

    const started = await gen.next();
    expect(started.done).toBe(false);
    expect((started.value as AgentEvent).type).toBe('tool_call_start');

    // 让工具真正进入执行（等待信号）后再中断
    const inFlight = gen.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();

    const results: ToolResult[] = [];
    let next = await inFlight;
    while (!next.done) {
      const event = next.value as AgentEvent;
      if (event.type === 'tool_call_result') {
        results.push(event.data.result);
      }
      next = await gen.next();
    }
    return results;
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

describe('ToolOrchestrator abortMode', () => {
  it('abortMode=self 的工具结果不被通用中断文案覆盖', async () => {
    const results = await driveWithAbort('self');
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(results[0].content).toContain('自身中断结果');
    expect(results[0].interrupted).toBeUndefined();
  });

  it('默认 race 的工具中断时得到通用副作用提示', async () => {
    const results = await driveWithAbort('race');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ interrupted: true });
    expect(results[0].error).toContain('工具执行被中断（可能已产生副作用）');
  });
});

/** 需要确认的假工具：destructive 决定事件是否带「不可回滚」标记 */
class ConfirmableTool extends BaseTool {
  readonly name: string;
  description = 'test';
  parameters = { type: 'object', properties: {} } as any;
  requiresConfirmation = true;
  readOnly = false;
  destructive: boolean;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 10_000;
  truncate: 'head' | 'tail' = 'head';

  constructor(name: string, destructive: boolean) {
    super();
    this.name = name;
    this.destructive = destructive;
  }

  protected async run(): Promise<ToolResult> {
    return this.success('ok');
  }
}

/** 驱动一次确认流，收集全部事件 */
async function driveConfirm(name: string, destructive: boolean): Promise<AgentEvent[]> {
  const sandbox = mkdtempSync(join(tmpdir(), 'tool-orchestrator-meta-'));
  try {
    const toolManager = new ToolManager(sandbox);
    toolManager.register(new ConfirmableTool(name, destructive));
    const orchestrator = new ToolOrchestrator({
      toolManager,
      contextManager: new ContextManager(),
      logger: new NullLogger(),
      isAborted: () => false,
      getSignal: () => undefined,
      onConfirm: async () => true,
      getToolContext: () => ({ projectPath: sandbox }),
    });

    const gen = orchestrator.execute({ id: 'tc-1', name, arguments: {} }, 1, new Set());
    const events: AgentEvent[] = [];
    let next = await gen.next();
    while (!next.done) {
      events.push(next.value as AgentEvent);
      next = await gen.next();
    }
    return events;
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

describe('ToolOrchestrator 破坏性元数据', () => {
  it('destructive 工具的确认与开始事件带标记', async () => {
    const events = await driveConfirm('danger_tool', true);

    const confirm = events.find((event) => event.type === 'tool_call_confirm');
    const start = events.find((event) => event.type === 'tool_call_start');
    expect(confirm).toMatchObject({ data: { destructive: true } });
    expect(start).toMatchObject({ data: { destructive: true } });
  });

  it('非 destructive 工具不带标记', async () => {
    const events = await driveConfirm('safe_tool', false);

    const confirm = events.find((event) => event.type === 'tool_call_confirm');
    const start = events.find((event) => event.type === 'tool_call_start');
    expect(confirm).toBeDefined();
    expect((confirm as { data: { destructive?: boolean } }).data.destructive).toBeUndefined();
    expect((start as { data: { destructive?: boolean } }).data.destructive).toBeUndefined();
  });
});
