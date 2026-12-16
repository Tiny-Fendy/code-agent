/**
 * VCR 回放：把 cassette 的原始文本块还原为一条 HTTP 响应
 *
 * 接入点是全局 fetch（SSEClient 默认使用），因此 OpenAICompatibleProvider
 * 的解析、累积与错误分类全部走原路径，回放层不伪造任何 SSE 事件或错误对象。
 *
 * 回放语义：
 * - 按 cassette.exchanges 顺序消费；每次调用取下一份交换，耗尽即拒绝（不悄悄复用）
 * - 非 2xx 用普通文本响应表达，让连接层按 HTTP 错误分类
 * - failure 交换以 fetch 拒绝表达，对应录制时的网络失败
 * - 过滤 content-encoding / content-length / transfer-encoding：录制值来自真实网络，
 *   回放时内容已是明文，保留这些头会让消费方误判编码
 */

import { assertCassette, type Cassette, type CassetteExchange } from './types.js';

/** 回放时不透传的响应头（与内容编码 / 分块相关） */
const DROPPED_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding']);

function replayHeaders(exchange: CassetteExchange): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(exchange.headers ?? {})) {
    if (!DROPPED_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  }
  if (!headers.has('content-type')) headers.set('content-type', 'text/event-stream');
  return headers;
}

/** 把文本块按到达顺序推入响应流（零延迟：回放不模拟网络节奏） */
function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

/**
 * 构造回放用 fetch
 * @param cassetteLike 已解析的 cassette JSON（结构 / 版本不合法直接抛错）
 */
export function createReplayFetch(cassetteLike: unknown): typeof fetch {
  const cassette: Cassette = assertCassette(cassetteLike);
  let cursor = 0;

  const replay: typeof fetch = async () => {
    const exchange = cassette.exchanges[cursor];
    cursor += 1;
    if (!exchange) {
      throw new TypeError(
        `[vcr] cassette 仅有 ${cassette.exchanges.length} 次交换，第 ${cursor} 次请求无样本`,
      );
    }
    if (exchange.failure) {
      throw new TypeError(`[vcr] 录制时为连接失败：${exchange.failure.message}`);
    }

    const headers = replayHeaders(exchange);
    if (exchange.status < 200 || exchange.status >= 300) {
      return new Response(exchange.chunks.join(''), { status: exchange.status, headers });
    }
    return new Response(streamOf(exchange.chunks), { status: exchange.status, headers });
  };

  return replay;
}
