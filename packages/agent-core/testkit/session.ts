/**
 * Session 单测夹具（独立 testkit 目录，不随内核产物发布）
 *
 * 提供：可控时钟、递增 ID、内存 store、确认桩，以及把假 LLM 注入 Session 内部 Agent 的助手。
 */

import { vi } from 'vitest';
import type {
  AgentConfig,
  AgentEvent,
  SessionEvent,
  SessionId,
  SessionStatus,
} from '../src/types.js';
import { Agent } from '../src/agent/Agent.js';
import { LLMProvider, LLMEventType } from '../src/llm/LLMProvider.js';
import type {
  ChatCompletionParams,
  LLMEvent,
  LLMRequest,
} from '../src/llm/LLMProvider.js';
import { NullLogger } from '../src/logging/NullLogger.js';
import { createSequentialIdFactory } from '../src/session/ids.js';
import type { Clock, SessionPorts } from '../src/session/ports.js';
import { Session } from '../src/session/Session.js';
import { InMemorySessionStore } from '../src/session/stores/InMemorySessionStore.js';
import type { SessionScope, RunResult } from '../src/session/types.js';
import type { AgentMode } from '../src/tools/toolProfiles.js';

/** 按调用序号返回脚本的假 LLM */
export class FakeProvider extends LLMProvider {
  readonly calls: ChatCompletionParams[] = [];
  constructor(private readonly script: (callIndex: number) => AsyncGenerator<LLMEvent>) {
    super('fake-key', 'http://fake');
  }
  chat(params: ChatCompletionParams): LLMRequest {
    this.calls.push(params);
    return { events: this.script(this.calls.length - 1), abort: () => {} };
  }
}

/** 单轮纯文本脚本 */
export function textScript(content: string) {
  return async function* (): AsyncGenerator<LLMEvent> {
    yield { type: LLMEventType.TextDelta, data: { delta: content } };
    yield { type: LLMEventType.MessageComplete, data: { message: { role: 'assistant', content }, step: 1 } };
  };
}

/** 单轮 run_command 工具调用脚本（用于确认链路） */
export function runCommandScript(toolCallId = 'tc-cmd') {
  return async function* (): AsyncGenerator<LLMEvent> {
    yield {
      type: LLMEventType.MessageComplete,
      data: {
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: toolCallId, name: 'run_command', arguments: { command: 'echo hi' } }],
        },
        step: 1,
      },
    };
  };
}

/** 首轮请求高危工具、后续轮给出文本（确认链路收口用） */
export function toolThenTextScript(content = '已拒绝，继续', toolCallId = 'tc-cmd') {
  return async function* (callIndex: number): AsyncGenerator<LLMEvent> {
    if (callIndex === 0) {
      yield* runCommandScript(toolCallId)();
      return;
    }
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content }, step: 1 },
    };
  };
}

export function collect(gen: AsyncGenerator<SessionEvent, RunResult>) {
  return collectEvents(gen);
}

export async function collectEvents<T extends AgentEvent, R>(gen: AsyncGenerator<T, R>) {
  const events: T[] = [];
  let r = await gen.next();
  while (!r.done) {
    events.push(r.value);
    r = await gen.next();
  }
  return { events, result: r.value };
}

export function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return { apiKey: 'fake-key', baseUrl: 'http://fake', model: 'fake-model', ...overrides };
}

export function makeScope(overrides: Partial<SessionScope> = {}): SessionScope {
  return { workspace: '/tmp/project', configSnapshot: { model: 'fake-model' }, ...overrides };
}

export function createHarness() {
  const store = new InMemorySessionStore();
  const time = { current: 1000 };
  const clock: Clock = { now: () => time.current };
  const ids = createSequentialIdFactory('t');
  const confirm = vi.fn<NonNullable<SessionPorts['confirm']>>(async () => true);
  const ports: SessionPorts = { store, confirm, clock, ids, logger: new NullLogger() };
  const scope = makeScope();
  const config = makeConfig();

  return {
    store,
    time,
    clock,
    ids,
    confirm,
    ports,
    scope,
    config,
    /** 创建新会话（可临时替换端口 / 指定初始模式） */
    create(
      options: { scope?: SessionScope; ports?: SessionPorts; mode?: AgentMode } = {},
    ) {
      return Session.create({
        config,
        scope: options.scope ?? scope,
        ports: options.ports ?? ports,
        ...(options.mode ? { mode: options.mode } : {}),
      });
    },
    /** 从 store 恢复会话 */
    load(sessionId: SessionId) {
      return Session.load(sessionId, { config, scope, ports });
    },
    /** 把假 LLM 注入会话内部的 Agent（Agent 未提供 Provider 注入点） */
    useProvider(session: Session, provider: LLMProvider) {
      const agent = (session as unknown as { agent: Agent }).agent;
      (agent as unknown as { llm: LLMProvider }).llm = provider;
    },
    /** 从 store 读出的 meta 状态 */
    async storedStatus(sessionId: SessionId): Promise<SessionStatus> {
      return (await store.load(sessionId)).meta.status;
    },
  };
}
