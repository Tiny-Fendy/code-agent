/**
 * 运行轨迹投影与写入端口
 *
 * 契约：内核只投影结构元数据（无正文 / 无工具参数），逐事件交给 `RunTraceSink`；
 * 端口异常不得影响本轮执行。
 */

import { describe, expect, it } from 'vitest';
import { FakeProvider, collect, createHarness } from '../../../testkit/session.js';
import { LLMEventType } from '../../llm/LLMProvider.js';
import type { TraceEntry } from '../trace.js';

/** 首轮调用 run_command（需确认），第二轮收尾 */
function toolScript(advance: () => void): FakeProvider {
  return new FakeProvider(async function* (callIndex) {
    if (callIndex === 0) {
      yield { type: LLMEventType.TextDelta, data: { delta: '准备执行' } };
      advance();
      yield {
        type: LLMEventType.MessageComplete,
        data: {
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'tc-1', name: 'run_command', arguments: { command: 'echo secret-token' } },
            ],
          },
          step: 1,
        },
      };
      return;
    }
    advance();
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content: '完成' }, step: 2 },
    };
  });
}

describe('Session 运行轨迹', () => {
  it('投影结构元数据：丢弃增量与正文，保留工具与终局标记', async () => {
    const entries: TraceEntry[] = [];
    const h = createHarness();
    const session = await h.create({
      ports: {
        ...h.ports,
        trace: {
          record(_sessionId, _runId, entry) {
            entries.push(entry);
          },
        },
      },
    });
    h.useProvider(
      session,
      toolScript(() => {
        h.time.current += 5;
      }),
    );

    const { result } = await collect(session.startRun('跑一下'));

    expect(result.outcome).toMatchObject({ status: 'completed' });
    expect(entries[0]).toEqual({ type: 'run_start', at: 1000, index: 1 });
    expect(entries.at(-1)).toMatchObject({ type: 'end', status: 'completed' });

    const types = entries.map((entry) => entry.type);
    expect(types).toContain('step');
    expect(types).toContain('tool_start');
    expect(types).toContain('tool_confirm');
    expect(types).toContain('tool_end');

    const toolEnd = entries.find((entry) => entry.type === 'tool_end');
    expect(toolEnd).toMatchObject({
      type: 'tool_end',
      toolCallId: 'tc-1',
      ok: expect.any(Boolean),
    });
    expect(toolEnd && 'durationMs' in toolEnd ? toolEnd.durationMs : undefined).toBeGreaterThanOrEqual(0);

    // 工具参数与结果正文不得出现在轨迹里
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('echo secret-token');
    expect(serialized).not.toContain('退出码');
  });

  it('轨迹端口异常不影响本轮执行', async () => {
    const h = createHarness();
    const session = await h.create({
      ports: {
        ...h.ports,
        trace: {
          record() {
            throw new Error('disk full');
          },
        },
      },
    });
    h.useProvider(session, toolScript(() => {}));

    const { events, result } = await collect(session.startRun('跑一下'));

    expect(result.outcome).toMatchObject({ status: 'completed' });
    expect(events.some((event) => event.type === 'tool_call_result')).toBe(true);
  });

  it('未注入轨迹端口：行为不变', async () => {
    const h = createHarness();
    const session = await h.create();
    h.useProvider(session, toolScript(() => {}));

    const { result } = await collect(session.startRun('跑一下'));

    expect(result.outcome).toMatchObject({ status: 'completed' });
  });
});
