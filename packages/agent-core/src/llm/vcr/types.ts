/**
 * VCR cassette 格式（L2.5 录制回放）
 *
 * 设计见 openspec/changes/010-evaluation-and-v1-closure/change.md D-8.2：
 * cassette 保存「网络到达的原始文本块」而不是解析后的事件，回放时仍走
 * SSEClient 的 SSE 解析、严格 JSON 解析与 Provider 的错误翻译，
 * 因此样本能真实覆盖流式解析与错误路径。
 *
 * 版本化：cassetteVersion 与代码不一致时直接报错，不静默回退——
 * provider 协议一旦变化，旧样本必须重新录制，否则测的是过期协议。
 */

/** 当前支持的 cassette 版本 */
export const CASSETTE_VERSION = 1;

/** 录制时的请求（仅供追溯；回放不按它匹配参数） */
export interface CassetteRequest {
  method: string;
  url: string;
  /** 请求体原文（JSON 字符串）；无请求体时缺省 */
  body?: string;
}

/** 一次 fetch 交换：连接层失败用 failure 表达，成功则记录状态与数据块 */
export interface CassetteExchange {
  /** HTTP 状态码；0 表示连接层失败（fetch 拒绝） */
  status: number;
  headers: Record<string, string>;
  /** 网络到达的 UTF-8 文本块，按到达顺序回放 */
  chunks: string[];
  /** 录制时 fetch 直接拒绝的错误信息 */
  failure?: { message: string };
}

export interface Cassette {
  cassetteVersion: number;
  /** 录制时间（ISO 8601），用于判断样本新旧 */
  recordedAt: string;
  request: CassetteRequest;
  /** 一次 cassette 可包含多次交换（如重试场景），按顺序消费 */
  exchanges: CassetteExchange[];
}

/** 校验并返回 cassette（结构不符 / 版本失配即抛错） */
export function assertCassette(value: unknown): Cassette {
  if (typeof value !== 'object' || value === null) {
    throw new Error('[vcr] cassette 不是对象');
  }
  const candidate = value as Partial<Cassette>;
  if (candidate.cassetteVersion !== CASSETTE_VERSION) {
    throw new Error(
      `[vcr] cassette 版本失配：样本为 ${String(candidate.cassetteVersion)}，当前支持 ${CASSETTE_VERSION}；` +
        'provider 协议变化后需要重新录制',
    );
  }
  if (typeof candidate.recordedAt !== 'string') {
    throw new Error('[vcr] cassette 缺少 recordedAt');
  }
  const { request } = candidate;
  if (!request || typeof request.method !== 'string' || typeof request.url !== 'string') {
    throw new Error('[vcr] cassette.request 需要 method / url');
  }
  if (!Array.isArray(candidate.exchanges) || candidate.exchanges.length === 0) {
    throw new Error('[vcr] cassette.exchanges 不能为空');
  }
  for (const [index, exchange] of candidate.exchanges.entries()) {
    if (!exchange || typeof exchange.status !== 'number' || !Array.isArray(exchange.chunks)) {
      throw new Error(`[vcr] cassette.exchanges[${index}] 需要 status 与 chunks`);
    }
    if (exchange.chunks.some(chunk => typeof chunk !== 'string')) {
      throw new Error(`[vcr] cassette.exchanges[${index}].chunks 必须是字符串数组`);
    }
  }
  return candidate as Cassette;
}
