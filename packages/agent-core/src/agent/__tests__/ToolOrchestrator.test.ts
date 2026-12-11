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
