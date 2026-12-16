/**
 * VCR 录制：包一层 fetch，把真实响应边转发边落样本
 *
 * 只在显式录制脚本（scripts/record-vcr.mjs）中使用，不进入测试默认路径：
 * 录制需要真实 key 与网络，回放才是 L2.5 的日常形态。
 *
 * 关键约束：调用方必须把响应流消费完，否则样本可能缺尾部数据块。
 * 录制不改变调用方看到的数据：响应体经 tee 分流，原响应原样返回。
 */

import type { CassetteExchange, CassetteRequest } from './types.js';

export interface RecordedCall {
  request: CassetteRequest;
  exchange: CassetteExchange;
}

export interface RecordingFetchOptions {
  /** 真实 fetch（录制时通常是全局 fetch） */
  inner: typeof fetch;
  /** 每次交换结束（成功流读完 / 连接失败）时回调 */
  onRecord: (call: RecordedCall) => void;
}

function requestOf(input: RequestInfo | URL, init?: RequestInit): CassetteRequest {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const request: CassetteRequest = { method, url };
  if (typeof init?.body === 'string') request.body = init.body;
  return request;
}

async function drain(
  body: ReadableStream<Uint8Array>,
  exchange: CassetteExchange,
  request: CassetteRequest,
  onRecord: (call: RecordedCall) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      exchange.chunks.push(decoder.decode(value, { stream: true }));
    }
  } catch {
    // 流在中途断开：已到达的数据块保留，回放时表现为「无 [DONE] 的提前结束」
  } finally {
    const tail = decoder.decode();
    if (tail) exchange.chunks.push(tail);
    onRecord({ request, exchange });
  }
}

/** 构造录制用 fetch */
export function createRecordingFetch(options: RecordingFetchOptions): typeof fetch {
  const recording: typeof fetch = async (input, init) => {
    const request = requestOf(input, init);

    let response: Response;
    try {
      response = await options.inner(input, init);
    } catch (err) {
      options.onRecord({
        request,
        exchange: {
          status: 0,
          headers: {},
          chunks: [],
          failure: { message: err instanceof Error ? err.message : String(err) },
        },
      });
      throw err;
    }

    const exchange: CassetteExchange = {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      chunks: [],
    };

    if (!response.body) {
      options.onRecord({ request, exchange });
      return response;
    }

    const [forCaller, forRecord] = response.body.tee();
    void drain(forRecord, exchange, request, options.onRecord);
    return new Response(forCaller, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  return recording;
}
