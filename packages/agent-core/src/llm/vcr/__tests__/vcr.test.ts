/**
 * L2.5 录制回放（VCR）测试
 *
 * 样本以「原始 SSE 文本块」形式回放，因此断言覆盖的是真实解析路径：
 * 注释行、[DONE] 哨兵、工具调用增量拼接、HTTP 错误、畸形 data、无 [DONE] 的提前结束。
 * 录制器用例验证「录制 → 回放」得到同一事件序列，保证样本可自证。
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../../OpenAICompatible.js';
import {
  LLMEventType,
  type ChatCompletionParams,
  type LLMEvent,
  type LLMRequest,
} from '../../LLMProvider.js';
import type { ChatMessage } from '../../../types.js';
import { createRecordingFetch, createReplayFetch, type RecordedCall } from '../index.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseParams: ChatCompletionParams = {
  model: 'deepseek-chat',
  messages: [{ role: 'user', content: 'hi' }],
};

const provider = () => new OpenAICompatibleProvider('vcr-key', 'https://api.test.com/v1');

/** 读取样本并把它接到全局 fetch（SSEClient 默认取全局 fetch） */
function replay(name: string): unknown {
  const cassette = JSON.parse(
    readFileSync(new URL(`../__fixtures__/${name}.json`, import.meta.url), 'utf8'),
  );
  vi.stubGlobal('fetch', createReplayFetch(cassette));
  return cassette;
}

async function collect(request: LLMRequest): Promise<LLMEvent[]> {
  const events: LLMEvent[] = [];
  for await (const event of request.events) events.push(event);
  return events;
}

const errorOf = (event: LLMEvent) =>
  event.data as { message: string; kind: string; retryable: boolean; status?: number };
const messageOf = (event: LLMEvent): ChatMessage => (event.data as { message: ChatMessage }).message;

describe('回放：正常流', () => {
  it('文本流：注释行被忽略，增量拼接与终局消息一致', async () => {
    replay('text-stream');

    const events = await collect(provider().chat(baseParams));

    expect(events.map(e => e.type)).toEqual([
      LLMEventType.TextDelta,
      LLMEventType.TextDelta,
      LLMEventType.TextDelta,
      LLMEventType.MessageComplete,
    ]);
    const deltas = events
      .filter(e => e.type === LLMEventType.TextDelta)
      .map(e => (e.data as { delta: string }).delta);
    const text = 'SSE（Server-Sent Events）是一种基于 HTTP 的服务器单向推送事件的协议。';
    expect(deltas.join('')).toBe(text);
    expect(messageOf(events.at(-1)!)).toEqual({ role: 'assistant', content: text });
  });

  it('工具调用流：arguments 增量按 index 拼接，流末解析为完整对象', async () => {
    replay('tool-call-stream');

    const events = await collect(provider().chat(baseParams));

    const partials = events
      .filter(e => e.type === LLMEventType.ToolCallDelta)
      .map(e => (e.data as { toolCalls: { arguments: string }[] }).toolCalls[0].arguments);
    // 前两段参数是不完整 JSON，回放保留真实增量形态
    expect(partials).toEqual([
      '',
      '{"path":',
      '{"path":"src/llm/OpenAICompatible.ts"}',
    ]);

    const message = messageOf(events.at(-1)!);
    expect(message.toolCalls).toEqual([
      {
        id: 'call_vcr_read',
        name: 'read_file',
        arguments: { path: 'src/llm/OpenAICompatible.ts' },
      },
    ]);
  });
});

describe('回放：错误路径', () => {
  it('429：翻译为 rate_limit，可重试，并带状态码', async () => {
    replay('rate-limit-429');

    const events = await collect(provider().chat(baseParams));

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(LLMEventType.Error);
    expect(errorOf(events[0])).toMatchObject({
      kind: 'rate_limit',
      retryable: true,
      status: 429,
    });
  });

  it('畸形 data：严格解析失败，翻译为 invalid_output 且不产出终局消息', async () => {
    replay('malformed-data');

    const events = await collect(provider().chat(baseParams));

    expect(events.map(e => e.type)).toEqual([LLMEventType.Error]);
    expect(errorOf(events[0])).toMatchObject({ kind: 'invalid_output', retryable: true });
  });

  it('无 [DONE] 且无内容：按输出流断裂处理', async () => {
    replay('broken-stream');

    const events = await collect(provider().chat(baseParams));

    expect(events).toHaveLength(1);
    expect(errorOf(events[0])).toMatchObject({ kind: 'stream_broken', retryable: true });
  });
});

describe('回放：样本约束', () => {
  it('版本失配：构造即报错，不静默回退', () => {
    const cassette = JSON.parse(
      readFileSync(new URL('../__fixtures__/text-stream.json', import.meta.url), 'utf8'),
    );

    expect(() => createReplayFetch({ ...cassette, cassetteVersion: 2 })).toThrow(/版本失配/);
  });

  it('交换耗尽：第二次请求被拒绝，按网络错误收口', async () => {
    replay('text-stream');

    await collect(provider().chat(baseParams));
    const events = await collect(provider().chat(baseParams));

    expect(events).toHaveLength(1);
    expect(errorOf(events[0]).kind).toBe('network');
    expect(errorOf(events[0]).message).toContain('[vcr]');
  });
});

describe('录制 → 回放', () => {
  const encoder = new TextEncoder();
  const sseChunk = (content: string): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-record',
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    })}\n\n`;

  it('录制成功交换：请求信息与数据块完整，回放得到同一事件序列', async () => {
    const recorded: RecordedCall[] = [];
    const inner: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of [sseChunk('你'), sseChunk('好'), 'data: [DONE]\n\n']) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );

    vi.stubGlobal('fetch', createRecordingFetch({ inner, onRecord: call => recorded.push(call) }));
    const first = await collect(provider().chat(baseParams));

    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    const [call] = recorded;
    expect(call.request.method).toBe('POST');
    expect(call.request.url).toBe('https://api.test.com/v1/chat/completions');
    expect(call.request.body).toContain('"stream":true');
    expect(call.exchange.status).toBe(200);
    expect(call.exchange.chunks.join('')).toContain('data: [DONE]');

    vi.stubGlobal(
      'fetch',
      createReplayFetch({
        cassetteVersion: 1,
        recordedAt: new Date().toISOString(),
        request: call.request,
        exchanges: [call.exchange],
      }),
    );
    const second = await collect(provider().chat(baseParams));

    expect(second.map(e => e.type)).toEqual(first.map(e => e.type));
    expect(messageOf(second.at(-1)!).content).toBe('你好');
  });

  it('录制连接失败：保存失败原因，回放同样以网络错误收口', async () => {
    const recorded: RecordedCall[] = [];
    const inner: typeof fetch = async () => {
      throw new TypeError('ECONNRESET');
    };

    vi.stubGlobal('fetch', createRecordingFetch({ inner, onRecord: call => recorded.push(call) }));
    const events = await collect(provider().chat(baseParams));

    expect(errorOf(events[0]).kind).toBe('network');
    expect(recorded).toHaveLength(1);
    expect(recorded[0].exchange).toMatchObject({
      status: 0,
      failure: { message: 'ECONNRESET' },
    });

    vi.stubGlobal(
      'fetch',
      createReplayFetch({
        cassetteVersion: 1,
        recordedAt: new Date().toISOString(),
        request: recorded[0].request,
        exchanges: [recorded[0].exchange],
      }),
    );
    const replayed = await collect(provider().chat(baseParams));

    expect(errorOf(replayed[0]).kind).toBe('network');
  });
});
