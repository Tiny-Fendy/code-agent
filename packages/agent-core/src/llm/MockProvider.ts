/**
 * Mock LLM Provider —— 开发态剧本驱动（非正式功能）
 *
 * 用剧本（ChatMessage 序列）合成与真实 Provider 同构的事件流，
 * 驱动除 LLM 本身外的全链路验证（工具链、确认流、压缩、finish），
 * 并用于后期问题复现——不消耗 token、可稳定重放。
 *
 * 切换机制（外部零感知，Agent / 调用方零改动）：
 * - 类 API：setMockProvider(provider) 显式设置，支持动态剧本等完整能力
 * - 环境变量：CODE_AGENT_MOCK_SCRIPT=<path> 指向 JSON 剧本（静态消息数组），
 *   首次调用时惰性加载；加载失败进入错误态，每次调用报错，绝不回退真实 LLM
 * - 优先级：显式 setMockProvider > 环境变量 > 关闭
 * - clearMockProvider() 清除全部 mock 状态（含 env 缓存），供测试隔离
 *
 * 委托点在 OpenAICompatibleProvider.chat() 入口（见 design.md D1/D2）。
 */

import { readFileSync } from 'node:fs';
import {
  LLMProvider,
  LLMEventType,
  type ChatCompletionParams,
  type LLMEvent,
  type LLMRequest,
} from './LLMProvider.js';
import type { ChatMessage } from '../types.js';
import type { ErrorKind, LLMErrorData } from '../errors/kinds.js';

/** 剧本错误条目：驱动九分类 / 重试路径（不发网络） */
export interface MockErrorTurn {
  error: string;
  kind?: ErrorKind;
  retryable?: boolean;
  hint?: string;
}

/** 单个剧本条目的产出：正常消息或错误条目 */
export type MockTurnResult = ChatMessage | MockErrorTurn;

/** 剧本条目：静态消息、错误条目，或按请求动态生成（可检查 params.messages 做有状态剧本） */
export type MockTurn =
  | MockTurnResult
  | ((params: ChatCompletionParams) => MockTurnResult | Promise<MockTurnResult>);

/** 分支条件：最后一条 tool 消息内容包含该子串时命中 */
export interface MockBranchCase {
  whenToolContains: string;
  turns: MockTurn[];
}

/** 分支节点：按上一条工具结果选择后续剧本（仅场景配置可用） */
export interface MockBranchTurn {
  branch: MockBranchCase[];
  /** 所有条件都未命中时使用 */
  default?: MockTurn[];
}

/** 场景内条目：普通剧本或分支节点 */
export type MockScenarioTurn = MockTurn | MockBranchTurn;

/** 场景配置：按用户话术切换剧本（dev / e2e 用） */
export interface MockScenario {
  /** 触发话术：最后一条 user 消息包含任一子串即命中 */
  trigger: string | string[];
  /** 命中后依次消耗的剧本条目；遇到分支节点时按上一条工具结果展开 */
  turns: MockScenarioTurn[];
}

/** 场景化剧本文件：`{ scenarios: [...], default?: [...] }` */
export interface MockScriptConfig {
  /** 文本/参数增量切分粒度（字符），默认 4 */
  chunkSize?: number;
  /** 每块之间的延迟（ms），默认 0 */
  delay?: number;
  scenarios: MockScenario[];
  /** 未命中任何场景时使用的剧本 */
  default?: MockTurn[];
}

export interface MockProviderOptions {
  /** 文本/参数增量切分粒度（字符），默认 4 */
  chunkSize?: number;
  /** 每块之间的延迟（ms），默认 0；手动观察流式效果时用 */
  delay?: number;
  /** 剧本耗尽行为：'error'（默认，yield Error 事件）| 'loop'（重复最后一条） */
  onExhausted?: 'error' | 'loop';
}

/** 默认增量切分粒度 */
const DEFAULT_CHUNK_SIZE = 4;

/** 环境变量名：JSON 剧本文件路径 */
const MOCK_SCRIPT_ENV = 'CODE_AGENT_MOCK_SCRIPT';

export class MockProvider extends LLMProvider {
  /** 收到的全部请求记录，供断言与排查 */
  readonly calls: ChatCompletionParams[] = [];

  private readonly script: MockTurn[];
  private readonly chunkSize: number;
  private readonly delayMs: number;
  private readonly exhaustedMode: 'error' | 'loop';
  private cursor = 0;
  /** 配置错误态：非空时每次调用均 yield Error（env 加载失败专用） */
  private readonly brokenMessage?: string;

  constructor(script: MockTurn[], options: MockProviderOptions = {}) {
    super('mock', 'mock://'); // apiKey/baseUrl 占位，mock 不发网络请求
    this.script = script;
    const chunk = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.chunkSize = chunk > 0 ? chunk : DEFAULT_CHUNK_SIZE;
    this.delayMs = options.delay ?? 0;
    this.exhaustedMode = options.onExhausted ?? 'error';
  }

  /** 配置错误实例：每次调用均 yield Error，绝不回退真实 LLM（防止意外消耗 token） */
  static broken(message: string): MockProvider {
    const instance = new MockProvider([]);
    (instance as unknown as { brokenMessage?: string }).brokenMessage = message;
    return instance;
  }

  chat(params: ChatCompletionParams): LLMRequest {
    // mock 无网络连接，abort 为空操作（句柄形态对齐真实 Provider）
    return { events: this.streamEvents(params), abort: () => {} };
  }

  private async *streamEvents(params: ChatCompletionParams): AsyncGenerator<LLMEvent> {
    this.calls.push(params);

    if (this.brokenMessage) {
      yield {
        type: LLMEventType.Error,
        data: { message: this.brokenMessage, kind: 'bad_request', retryable: false },
      };
      return;
    }

    const turn = await this.resolveTurn(params);
    if ('error' in turn) {
      yield {
        type: LLMEventType.Error,
        data: {
          message: turn.error.message,
          ...(turn.error.kind ? { kind: turn.error.kind } : {}),
          ...(turn.error.retryable !== undefined ? { retryable: turn.error.retryable } : {}),
          ...(turn.error.hint ? { hint: turn.error.hint } : {}),
        },
      };
      return;
    }

    yield* this.synthesize(turn.message);
  }

  /** 取剧本条目：消耗静态/动态条目，耗尽按 onExhausted 处理 */
  private async resolveTurn(
    params: ChatCompletionParams,
  ): Promise<{ message: ChatMessage } | { error: LLMErrorData }> {
    if (this.cursor >= this.script.length) {
      if (this.exhaustedMode === 'loop' && this.script.length > 0) {
        return this.materialize(this.script[this.script.length - 1], params);
      }
      return { error: { message: `Mock 剧本已耗尽（第 ${this.calls.length} 次调用）`, kind: 'bad_request', retryable: false } };
    }
    const turn = this.script[this.cursor++];
    return this.materialize(turn, params);
  }

  /** 静态条目直接使用；错误条目原样返回；动态函数执行（异常转为错误） */
  private async materialize(
    turn: MockTurn,
    params: ChatCompletionParams,
  ): Promise<{ message: ChatMessage } | { error: LLMErrorData }> {
    if (typeof turn === 'function') {
      try {
        return toTurnResult(await turn(params));
      } catch (err) {
        return { error: { message: `Mock 剧本执行失败: ${(err as Error).message}` } };
      }
    }
    return toTurnResult(turn);
  }

  /**
   * 事件合成：与真实 Provider 输出严格同构（design.md D3 硬约束）
   * content 与 toolCalls 并存时，先文本后工具调用
   */
  private async *synthesize(message: ChatMessage): AsyncGenerator<LLMEvent> {
    // ---- 文本增量 ----
    if (message.content) {
      for (const chunk of chunkString(message.content, this.chunkSize)) {
        yield { type: LLMEventType.TextDelta, data: { delta: chunk } };
        await sleep(this.delayMs);
      }
    }

    // ---- 工具调用增量：arguments JSON 串切分，每次携带全部 toolCall 的累积状态 ----
    if (message.toolCalls && message.toolCalls.length > 0) {
      const argChars = message.toolCalls.map(tc => [...JSON.stringify(tc.arguments ?? {})]);
      const acc = message.toolCalls.map(tc => ({ id: tc.id, name: tc.name, arguments: '' }));
      const maxLen = Math.max(...argChars.map(chars => chars.length));

      for (let i = 0; i < maxLen; i += this.chunkSize) {
        for (let t = 0; t < acc.length; t++) {
          acc[t] = { ...acc[t], arguments: acc[t].arguments + argChars[t].slice(i, i + this.chunkSize).join('') };
        }
        yield { type: LLMEventType.ToolCallDelta, data: { toolCalls: acc.map(tc => ({ ...tc })) } };
        await sleep(this.delayMs);
      }
    }

    // ---- 完整消息（深拷贝，避免同一对象引用被多次加入上下文） ----
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: structuredClone(message) },
    };
  }
}

// ---------------------------------------------------------------------------
// 模块级开关（OpenAICompatible 委托用）
// ---------------------------------------------------------------------------

let explicitMock: MockProvider | null = null;
/** undefined = 尚未初始化；null = 已初始化且未配置 */
let envMock: MockProvider | null | undefined = undefined;

/** 显式设置 mock 单例（类 API 入口，支持动态剧本等完整能力） */
export function setMockProvider(provider: MockProvider): void {
  explicitMock = provider;
}

/** 清除全部 mock 状态（显式单例 + env 惰性缓存），供测试隔离 */
export function clearMockProvider(): void {
  explicitMock = null;
  envMock = undefined;
}

/** mock 是否启用：显式 setMockProvider > 环境变量 > 关闭 */
export function mockEnabled(): boolean {
  return explicitMock !== null || loadEnvMock() !== null;
}

/** 取当前 mock 单例的请求句柄（调用方须先经 mockEnabled() 判断） */
export function mockRequest(params: ChatCompletionParams): LLMRequest {
  const provider = explicitMock ?? loadEnvMock();
  if (!provider) {
    // 防御分支：正常流程不会到达（mockEnabled 先行判断）
    return new MockProvider([]).chat(params);
  }
  return provider.chat(params);
}

/** 惰性加载环境变量剧本：首次调用读盘并缓存，此后不再重复读取 */
function loadEnvMock(): MockProvider | null {
  if (envMock !== undefined) return envMock;

  const path = process.env[MOCK_SCRIPT_ENV];
  if (!path) {
    envMock = null;
    return null;
  }

  envMock = loadScriptFile(path);
  return envMock;
}

/** 读取 JSON 剧本文件；任何失败都返回错误态实例（fail-loud，绝不回退真实 LLM） */
function loadScriptFile(path: string): MockProvider {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (Array.isArray(data)) {
      return new MockProvider(data.map((item, i) => toTurn(item, `第 ${i + 1} 条`)));
    }
    if (isScriptConfig(data)) {
      const config = parseScriptConfig(data);
      return new MockProvider([createScenarioRouter(config)], {
        chunkSize: config.chunkSize,
        delay: config.delay,
        // 路由函数自身管理场景游标；外层剧本只有一条，用 loop 让它每次请求都被调用
        onExhausted: 'loop',
      });
    }
    throw new Error('剧本必须是 ChatMessage 数组或含 scenarios 的场景配置对象');
  } catch (err) {
    return MockProvider.broken(`Mock 剧本加载失败（${MOCK_SCRIPT_ENV}=${path}）: ${(err as Error).message}`);
  }
}

/** 单条剧本校验：错误条目或带 role/content 的消息 */
function toTurn(item: unknown, label: string): MockTurn {
  if (!item || typeof item !== 'object') {
    throw new Error(`剧本${label}不是对象`);
  }
  if (isErrorTurn(item)) {
    if (typeof item.error !== 'string') {
      throw new Error(`剧本${label}的 error 必须是字符串`);
    }
    return {
      error: item.error,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.retryable !== undefined ? { retryable: item.retryable } : {}),
      ...(item.hint ? { hint: item.hint } : {}),
    };
  }
  const msg = item as ChatMessage;
  if (typeof msg.role !== 'string' || typeof msg.content !== 'string') {
    throw new Error(`剧本${label}缺少 role/content 或 error 字段`);
  }
  return msg;
}

/** 场景条目校验：分支节点或普通剧本 */
function toScenarioTurn(item: unknown, label: string): MockScenarioTurn {
  if (isBranchTurn(item)) {
    if (item.branch.length === 0) {
      throw new Error(`${label}的 branch 不能为空`);
    }
    const branch = item.branch.map((branchCase, i) => {
      if (
        !branchCase ||
        typeof branchCase.whenToolContains !== 'string' ||
        branchCase.whenToolContains === ''
      ) {
        throw new Error(`${label}分支第 ${i + 1} 条缺少 whenToolContains`);
      }
      if (!Array.isArray(branchCase.turns) || branchCase.turns.length === 0) {
        throw new Error(`${label}分支第 ${i + 1} 条缺少 turns`);
      }
      return {
        whenToolContains: branchCase.whenToolContains,
        turns: branchCase.turns.map((turn, j) =>
          toTurn(turn, `${label}分支 ${i + 1} 第 ${j + 1} 条`),
        ),
      };
    });
    const fallback = item.default?.map((turn, i) =>
      toTurn(turn, `${label}默认 第 ${i + 1} 条`),
    );
    return { branch, ...(fallback ? { default: fallback } : {}) };
  }
  return toTurn(item, label);
}

/** 分支节点判定 */
function isBranchTurn(turn: unknown): turn is MockBranchTurn {
  return !!turn && typeof turn === 'object' && Array.isArray((turn as MockBranchTurn).branch);
}

/** 按最后一条 tool 消息内容选择分支 */
function pickBranch(turn: MockBranchTurn, messages: ChatMessage[]): MockTurn[] {
  const lastTool = findLastToolMessage(messages);
  const text = lastTool?.content ?? '';
  for (const branchCase of turn.branch) {
    if (text.includes(branchCase.whenToolContains)) {
      return branchCase.turns;
    }
  }
  return (
    turn.default ?? [
      { error: 'Mock 分支未命中且没有 default', kind: 'bad_request', retryable: false },
    ]
  );
}

function findLastToolMessage(messages: ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool') return messages[i];
  }
  return undefined;
}

/** 场景配置形状判定 */
function isScriptConfig(data: unknown): data is MockScriptConfig {
  return (
    !!data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Array.isArray((data as MockScriptConfig).scenarios)
  );
}

/** 场景配置校验与规整 */
function parseScriptConfig(data: MockScriptConfig): MockScriptConfig {
  if (data.scenarios.length === 0) {
    throw new Error('场景配置 scenarios 不能为空');
  }
  const scenarios = data.scenarios.map((scenario, i) => {
    if (typeof scenario?.trigger !== 'string' && !Array.isArray(scenario?.trigger)) {
      throw new Error(`场景第 ${i + 1} 条缺少 trigger`);
    }
    if (!Array.isArray(scenario.turns) || scenario.turns.length === 0) {
      throw new Error(`场景第 ${i + 1} 条缺少 turns`);
    }
    return {
      trigger: scenario.trigger,
      turns: scenario.turns.map((turn, j) =>
        toScenarioTurn(turn, `场景 ${i + 1} 第 ${j + 1} 条`),
      ),
    };
  });
  const fallback = data.default?.map((turn, i) => toTurn(turn, `default 第 ${i + 1} 条`));
  return { ...data, scenarios, ...(fallback ? { default: fallback } : {}) };
}

/**
 * 场景路由：按最后一条 user 消息命中场景，并按「场景 + 该消息位置」重置游标。
 *
 * 同一次 Run 内 tool 结果追加在其后，最后一条 user 的位置不变，游标持续推进；
 * 用户发新消息时位置变化，游标归零（同一话术重复发送也会重新开始）。
 */
function createScenarioRouter(
  config: MockScriptConfig,
): (params: ChatCompletionParams) => MockTurnResult | Promise<MockTurnResult> {
  let activeKey: string | null = null;
  let activeUserIndex = -1;
  let activeTurns: MockScenarioTurn[] = [];
  let cursor = 0;

  return (params) => {
    const { content, index } = findLastUserMessage(params.messages);
    const matched = matchScenario(content, config);
    if (matched.key !== activeKey || index !== activeUserIndex) {
      activeKey = matched.key;
      activeUserIndex = index;
      cursor = 0;
      // 拷贝一份，分支展开时插入到游标后，不污染场景配置
      activeTurns = [...matched.turns];
    }
    for (;;) {
      if (cursor >= activeTurns.length) {
        return {
          error: `Mock 场景「${matched.key}」剧本已耗尽`,
          kind: 'bad_request',
          retryable: false,
        };
      }
      const turn = activeTurns[cursor++];
      if (isBranchTurn(turn)) {
        activeTurns.splice(cursor, 0, ...pickBranch(turn, params.messages));
        continue;
      }
      return typeof turn === 'function' ? turn(params) : turn;
    }
  };
}

function findLastUserMessage(messages: ChatMessage[]): { content: string; index: number } {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      return { content: messages[i].content ?? '', index: i };
    }
  }
  return { content: '', index: -1 };
}

function matchScenario(
  content: string,
  config: MockScriptConfig,
): { key: string; turns: MockScenarioTurn[] } {
  for (const scenario of config.scenarios) {
    const triggers = Array.isArray(scenario.trigger) ? scenario.trigger : [scenario.trigger];
    if (triggers.some((trigger) => content.includes(trigger))) {
      return { key: triggers.join('|'), turns: scenario.turns };
    }
  }
  return { key: 'default', turns: config.default ?? [] };
}

/** 条目产出归一：错误条目转为 LLMErrorData，正常消息原样返回 */
function toTurnResult(
  turn: MockTurnResult,
): { message: ChatMessage } | { error: LLMErrorData } {
  if (isErrorTurn(turn)) {
    const { error, ...rest } = turn;
    return { error: { message: error, ...rest } };
  }
  return { message: turn };
}

/** 剧本错误条目判定（ChatMessage 没有 error 字段） */
function isErrorTurn(turn: unknown): turn is MockErrorTurn {
  return (
    !!turn &&
    typeof turn === 'object' &&
    typeof (turn as MockErrorTurn).error === 'string' &&
    !('role' in turn)
  );
}

/** 按 Unicode 码点切分字符串（不截断多字节字符） */
function* chunkString(str: string, size: number): Generator<string> {
  const chars = [...str];
  for (let i = 0; i < chars.length; i += size) {
    yield chars.slice(i, i + size).join('');
  }
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise<void>(resolve => setTimeout(resolve, ms)) : Promise.resolve();
}
