/**
 * 运行轨迹落盘与读取
 *
 * 覆盖：JSONL 追加、终局/崩溃/缺失状态推导、损坏行跳过、条数上限与保留窗口。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NullLogger } from '@code-agent/agent-core';
import type { TraceEntry } from '@code-agent/agent-core';
import { StoragePaths } from '../StoragePaths.js';
import {
  MAX_TRACE_ENTRIES,
  MAX_TRACE_RUNS,
  RunTraceWriter,
  WorkspaceRunTrace,
  cleanupAllTraces,
} from '../trace.js';

describe('运行轨迹', () => {
  let root: string;
  let paths: StoragePaths;
  let writer: RunTraceWriter;
  let reader: WorkspaceRunTrace;
  const sessionId = 's-test';
  const runId = 't-run-1';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-store-'));
    paths = new StoragePaths(root);
    await fs.mkdir(paths.runsDir(sessionId), { recursive: true });
    writer = new RunTraceWriter({ paths, logger: new NullLogger() });
    reader = new WorkspaceRunTrace({ paths, logger: new NullLogger() });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeRunFile(targetRunId: string, withOutcome: boolean): Promise<void> {
    const file = paths.runFile(sessionId, targetRunId);
    const body = withOutcome
      ? {
          version: 1,
          runId: targetRunId,
          index: 1,
          input: 'hi',
          messages: [],
          startedAt: 1000,
          endedAt: 2000,
          outcome: { status: 'completed', steps: 1 },
        }
      : {
          version: 1,
          runId: targetRunId,
          index: 1,
          input: 'hi',
          messages: [],
          startedAt: 1000,
        };
    await fs.writeFile(file, JSON.stringify(body), 'utf8');
  }

  it('按事件顺序追加 JSONL，flush 后全部落盘', async () => {
    const entries: TraceEntry[] = [
      { type: 'run_start', at: 1000, index: 1 },
      { type: 'step', at: 1010, step: 1, attempt: 1, textChars: 3, toolCalls: 0 },
      { type: 'end', at: 1020, status: 'completed', steps: 1, durationMs: 20 },
    ];
    for (const entry of entries) {
      await writer.record(sessionId, runId, entry);
    }
    await writer.flush();

    const text = await fs.readFile(paths.traceFile(sessionId, runId), 'utf8');
    const lines = text.trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toEqual(entries);
  });

  it('Run 已有终局记录：状态为 complete', async () => {
    await writeRunFile(runId, true);
    await writer.record(sessionId, runId, { type: 'run_start', at: 1000, index: 1 });
    await writer.flush();

    const trace = await reader.read({ sessionId, runId });
    expect(trace.status).toBe('complete');
    expect(trace.entries).toHaveLength(1);
  });

  it('Run 无终局记录且轨迹无 end：推导为 crashed，不改写记录', async () => {
    await writeRunFile(runId, false);
    await writer.record(sessionId, runId, { type: 'run_start', at: 1000, index: 1 });
    await writer.record(sessionId, runId, {
      type: 'tool_start',
      at: 1005,
      toolCallId: 'tc-1',
      toolName: 'write_file',
    });
    await writer.flush();

    const trace = await reader.read({ sessionId, runId });
    expect(trace.status).toBe('crashed');
    expect(trace.entries.map((entry) => entry.type)).toEqual(['run_start', 'tool_start']);
  });

  it('没有轨迹文件：状态 missing，返回空数组', async () => {
    const trace = await reader.read({ sessionId, runId });
    expect(trace).toEqual({ sessionId, runId, status: 'missing', entries: [] });
  });

  it('损坏行（崩溃半行）跳过，其余可读', async () => {
    await fs.writeFile(
      paths.traceFile(sessionId, runId),
      '{"type":"run_start","at":1000,"index":1}\n{"type":"step"',
      'utf8',
    );

    const trace = await reader.read({ sessionId, runId });
    expect(trace.status).toBe('crashed');
    expect(trace.entries).toHaveLength(1);
  });

  it('超过条数上限只返回尾部并标记 truncated', async () => {
    const lines: string[] = [];
    for (let i = 0; i < MAX_TRACE_ENTRIES + 5; i++) {
      lines.push(
        JSON.stringify({ type: 'step', at: i, step: 1, attempt: 1, textChars: 1, toolCalls: 0 }),
      );
    }
    await fs.writeFile(paths.traceFile(sessionId, runId), `${lines.join('\n')}\n`, 'utf8');

    const trace = await reader.read({ sessionId, runId });
    expect(trace.entries).toHaveLength(MAX_TRACE_ENTRIES);
    expect(trace.truncated).toBe(true);
    expect(trace.entries.at(-1)).toMatchObject({ at: MAX_TRACE_ENTRIES + 4 });
  });

  it('新 Run 开始时清理更早轨迹：按会话保留最近 50 个', async () => {
    const total = MAX_TRACE_RUNS + 2;
    for (let i = 0; i < total; i++) {
      const file = paths.traceFile(sessionId, `t-old-${i}`);
      await fs.writeFile(file, '{"type":"end","at":1,"status":"completed","durationMs":0}\n', 'utf8');
      const stamp = new Date(Date.now() - (total - i) * 60_000);
      await fs.utimes(file, stamp, stamp);
    }

    await writer.record(sessionId, runId, { type: 'run_start', at: 1000, index: 1 });
    await writer.flush();

    const names = (await fs.readdir(paths.runsDir(sessionId))).filter((name) =>
      name.endsWith('.trace.jsonl'),
    );
    expect(names).toHaveLength(MAX_TRACE_RUNS);
    expect(names).toContain(`${runId}.trace.jsonl`);
  });

  it('启动清理遍历全部会话', async () => {
    const other = 's-other';
    await fs.mkdir(paths.runsDir(other), { recursive: true });
    for (let i = 0; i < MAX_TRACE_RUNS + 1; i++) {
      const file = paths.traceFile(other, `t-${i}`);
      await fs.writeFile(file, '{"type":"end","at":1,"status":"completed","durationMs":0}\n', 'utf8');
      const stamp = new Date(Date.now() - (MAX_TRACE_RUNS - i) * 60_000);
      await fs.utimes(file, stamp, stamp);
    }

    await cleanupAllTraces(paths, new NullLogger());

    const names = (await fs.readdir(paths.runsDir(other))).filter((name) =>
      name.endsWith('.trace.jsonl'),
    );
    expect(names).toHaveLength(MAX_TRACE_RUNS);
  });
});
