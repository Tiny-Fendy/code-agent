/**
 * VCR（L2.5 录制回放）对外入口
 *
 * 用法（测试侧）：
 *   vi.stubGlobal('fetch', createReplayFetch(cassette));
 *   const events = await collect(provider.chat(params));
 *
 * 生产代码零改动：接入点是 SSEClient 默认使用的全局 fetch。
 */

export { CASSETTE_VERSION, assertCassette } from './types.js';
export type { Cassette, CassetteExchange, CassetteRequest } from './types.js';
export { createReplayFetch } from './replay.js';
export { createRecordingFetch } from './record.js';
export type { RecordedCall, RecordingFetchOptions } from './record.js';
