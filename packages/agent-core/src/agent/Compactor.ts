/**
 * 上下文压缩编排
 *
 * - 摘要请求不带 tools（纯文本压缩）
 * - 压缩后预估仍超触发阈值 → 跳过应用（防抖防御，避免反复压缩）
 * - 摘要请求失败/中断 → 跳过本轮压缩，不中断任务
 * - 应用成功 → yield context_compact 事件
 * - forceCompact：上下文超限错误触发的强制压缩（跳过阈值检查）
 */

import type { AgentConfig, AgentEvent, Logger } from '../types.js';
import { LLMEventType, type LLMProvider, type LLMRequest } from '../llm/LLMProvider.js';
import type { ContextManager } from '../context/ContextManager.js';
import { AgentEvents } from './AgentEvents.js';

/**
 * 上下文压缩的摘要提示词（五段式结构，参考 OpenHands Condenser）
 * 摘要请求不携带 tools 定义，避免 LLM 在压缩轮再次调用工具
 */
const COMPACT_PROMPT = `你是对话记录压缩器。请把以下历史对话压缩为结构化摘要，供 AI 助手继续工作使用。

摘要按以下部分组织（没有内容的部分省略）：
1. 用户目标
2. 已完成的工作及结果
3. 关键文件与代码位置
4. 重要决策与约束
5. 待办事项

要求：
- 保留具体路径、命令、报错信息等可复用细节
- 简洁精炼，不超过 500 字
- 直接输出摘要内容，不要额外说明`;

/** 摘要输出的 token 上限，防止摘要本身撑爆窗口 */
const COMPACT_SUMMARY_MAX_TOKENS = 800;

export interface CompactorDeps {
  getProvider(): LLMProvider;
  getConfig(): AgentConfig;
  contextManager: ContextManager;
  logger: Logger;
  isAborted(): boolean;
  setCurrentRequest(request: LLMRequest | null): void;
  onSummary?: (summary: string) => void;
}

export class Compactor {
  constructor(private readonly deps: CompactorDeps) {}

  /** 常规触发：仅在逼近窗口阈值时压缩 */
  async *maybeCompact(): AsyncGenerator<AgentEvent, boolean, unknown> {
    const cm = this.deps.contextManager;
    if (!cm.shouldCompact()) return false;
    return yield* this.compact(false);
  }

  /** 强制压缩：上下文超限错误后调用，跳过阈值检查，尽量腾出空间 */
  async *forceCompact(): AsyncGenerator<AgentEvent, boolean, unknown> {
    return yield* this.compact(true);
  }

  private async *compact(force: boolean): AsyncGenerator<AgentEvent, boolean, unknown> {
    const cm = this.deps.contextManager;
    const logger = this.deps.logger;
    const range = cm.getCompactableRange();
    if (range.length === 0) return false;

    const before = cm.getTokenCount();
    logger.info(force ? '强制压缩触发' : '压缩触发', { before, range: range.length });
    const compactStartAt = Date.now();

    // 序列化摘要区为对话记录文本
    const transcript = range
      .map(m => {
        const calls = m.toolCalls
          ?.map(tc => `[调用工具 ${tc.name}] ${JSON.stringify(tc.arguments)}`)
          .join('\n');
        return `[${m.role}] ${m.content}${calls ? `\n${calls}` : ''}`;
      })
      .join('\n\n');

    let summary = '';
    const request = this.deps.getProvider().chat({
      model: this.deps.getConfig().model,
      messages: [
        { role: 'system', content: COMPACT_PROMPT },
        { role: 'user', content: transcript },
      ],
      temperature: 0,
      maxTokens: COMPACT_SUMMARY_MAX_TOKENS,
    });
    this.deps.setCurrentRequest(request);
    try {
      for await (const event of request.events) {
        if (this.deps.isAborted()) return false;
        if (event.type === LLMEventType.TextDelta) {
          summary += event.data.delta;
        } else if (event.type === LLMEventType.Error) {
          logger.warn('压缩摘要请求失败，跳过本轮压缩', {
            error: event.data.message as string,
          });
          return false; // 摘要请求出错 → 跳过压缩，任务继续
        }
      }
    } catch {
      logger.warn('压缩摘要请求异常，跳过本轮压缩');
      return false; // 网络/模型异常 → 跳过压缩，任务继续
    } finally {
      this.deps.setCurrentRequest(null);
    }

    summary = summary.trim();
    if (!summary) return false;

    // 防抖防御：常规压缩后仍超触发阈值（摘要体积过大）→ 跳过应用；
    // 强制压缩不做此检查：即使仍超限，应用后也一定减少了 token
    if (!force && cm.estimateAfterCompact(summary) >= cm.getCompactThreshold()) {
      logger.warn('压缩后预估仍超阈值，防抖跳过', {
        estimate: cm.estimateAfterCompact(summary),
        threshold: cm.getCompactThreshold(),
      });
      return false;
    }

    cm.compact(summary);
    this.deps.onSummary?.(summary);
    const after = cm.getTokenCount();
    logger.info('压缩完成', {
      before,
      after,
      durationMs: Date.now() - compactStartAt,
    });
    yield AgentEvents.contextCompact(before, after);
    return true;
  }
}
