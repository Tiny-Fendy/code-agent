/**
 * Agent 类 —— ReAct 循环的装配与生命周期外壳
 *
 * 【核心学习目标】理解 Agent 的思考-行动-观察循环（Reasoning + Acting）
 *
 * ReAct 模式工作原理：
 *   1. 思考(Reason)：LLM 根据对话历史判断下一步该做什么
 *   2. 行动(Act)：如果需要工具，调用工具执行
 *   3. 观察(Observe)：把工具执行结果回灌给 LLM
 *   4. 循环：LLM 基于新信息继续思考，直到给出最终答案
 *
 * 职责拆分（第四期）：
 *   ReActLoop        循环编排（何时思考、何时行动、何时结束）
 *   LLMCaller        单次思考阶段的流式往返
 *   ToolOrchestrator 工具确认 / 执行 / 观察回灌 / 中断补齐
 *   Compactor        上下文压缩触发与摘要应用
 *   本类             run 级取消源、abort、历史访问、协作对象装配
 *
 * 事件流（通过 AsyncGenerator 推送，只含过程数据）：
 *   text_delta       → 流式文本增量
 *   tool_call_delta  → 工具调用增量
 *   tool_call_confirm → 高危工具执行前请求用户确认（注入了确认回调时）
 *   tool_call_start  → 开始执行某个工具
 *   tool_call_result → 工具执行完成，返回结果
 *   message_complete → 一轮 LLM 响应完成
 *   context_compact  → 上下文压缩完成（历史摘要替换）
 *
 * 终局结果（生成器返回值 SendResult，穷尽五个退出点）：
 *   completed  → LLM 给出最终答案
 *   finished   → LLM 主动调用 finish 工具结束
 *   llmFailed  → LLM 调用失败（错误原因随结果带出，不走事件）
 *   maxSteps   → 达到最大思考步数
 *   aborted    → 被 abort() 中断
 */

import type {
  AgentConfig,
  AgentEvent,
  AgentOptions,
  ChatMessage,
  Logger,
  SendResult,
  ToolContext,
} from '../types.js';
import { LLMProvider, type LLMRequest } from '../llm/LLMProvider.js';
import { OpenAICompatibleProvider } from '../llm/OpenAICompatible.js';
import { ToolManager } from '../tools/ToolManager.js';
import { decideToolPolicy, toPolicyInput, type ToolPolicy } from '../tools/policy.js';
import { ContextManager } from '../context/ContextManager.js';
import { NullLogger } from '../logging/index.js';
import { Compactor } from './Compactor.js';
import { LLMCaller } from './LLMCaller.js';
import { ReActLoop } from './ReActLoop.js';
import { ToolOrchestrator } from './ToolOrchestrator.js';

/** 默认系统提示词 */
const DEFAULT_SYSTEM_PROMPT = `你是一个专业的代码开发助手，可以帮助用户编写、修改、审查和解释代码。

你可以使用提供的工具来完成任务。当你需要使用工具时，请直接调用工具，不要询问用户是否可以使用。

使用工具的规则：
1. 先思考需要做什么，然后选择合适的工具
2. 每次调用工具后，根据结果决定下一步
3. 如果工具执行失败，分析原因并尝试修正
4. 当你有足够信息回答用户问题时，直接给出最终答案
5. 当任务全部完成时，调用 finish 工具输出总结并结束循环

finish 工具的使用：
- 仅在确认所有子任务已完成、无遗留问题时调用 finish
- finish 的 summary 应包含：完成了什么、关键变更、遗留问题（如有）
- 不要只回复文字作为结束，必须显式调用 finish 工具

ask_user 工具的使用：
- 信息不足或存在多个合理方案时，先调用 ask_user 征询用户，不要凭空假设
- 能通过工具自行确认的信息（读文件、搜索）不要问用户
- 一次只问一个问题，选项控制在 2-4 个且互斥

回答要求：
- 代码要清晰、有注释
- 解释要简洁明了
- 遵循最佳实践`;

/** 组合最终系统提示词：基础提示词 + 宿主追加段（项目记忆等） */
function composeSystemPrompt(config: AgentConfig): string {
  const base = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const append = config.systemPromptAppend?.trim();
  return append ? `${base}\n\n${append}` : base;
}

export class Agent {
  private config: AgentConfig;
  private llm: LLMProvider;
  private toolManager: ToolManager;
  private contextManager: ContextManager;
  private toolContext: ToolContext;
  private maxSteps: number;
  private aborted = false;
  /** run 级取消源：门控等待 race 与工具中断提示共用一个信号，run 结束即清理 */
  private abortController: AbortController | null = null;
  /** 在途 LLM 请求句柄（含压缩摘要请求）：abort() 时立即中断，不等流事件到达 */
  private currentRequest: LLMRequest | null = null;
  private readonly logger: Logger;
  /** 工具权限策略（第九期）：可见性在构造时过滤，确认判定在每次调用前实时执行 */
  private readonly toolPolicy: ToolPolicy | undefined;

  private readonly loop: ReActLoop;

  constructor(config: AgentConfig, projectPath: string, options?: AgentOptions) {
    this.config = config;
    this.llm = new OpenAICompatibleProvider(config.apiKey, config.baseUrl);
    this.logger = options?.logger ?? new NullLogger();
    // 内置工具在 ToolManager 构造时自动注册；同一 logger 实例贯穿全链路
    this.toolManager = new ToolManager(projectPath, this.logger);
    this.toolPolicy = options?.toolPolicy;
    this.applyToolPolicy();
    this.toolContext = {
      projectPath,
      logger: this.logger,
      // 未注入时 ask_user 自行降级为错误观察，不在此处兜底
      requestUserInput: options?.onAskUser,
    };
    this.maxSteps = config.maxSteps ?? 10;
    this.contextManager = new ContextManager(
      config.contextTokens,
      options?.onMessage,
    );

    const compactor = new Compactor({
      getProvider: () => this.llm,
      getConfig: () => this.config,
      contextManager: this.contextManager,
      logger: this.logger,
      isAborted: () => this.aborted,
      setCurrentRequest: (request) => {
        this.currentRequest = request;
      },
      onSummary: options?.onSummary,
    });

    const retry = {
      sleep:
        options?.retry?.sleep ??
        ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))),
      random: options?.retry?.random ?? Math.random,
    };

    const caller = new LLMCaller({
      getProvider: () => this.llm,
      getConfig: () => this.config,
      contextManager: this.contextManager,
      toolManager: this.toolManager,
      logger: this.logger,
      isAborted: () => this.aborted,
      getSignal: () => this.toolContext.signal,
      setCurrentRequest: (request) => {
        this.currentRequest = request;
      },
      forceCompact: () => compactor.forceCompact(),
      retry,
    });

    const tools = new ToolOrchestrator({
      toolManager: this.toolManager,
      contextManager: this.contextManager,
      logger: this.logger,
      isAborted: () => this.aborted,
      getSignal: () => this.toolContext.signal,
      onConfirm: options?.onConfirm,
      toolPolicy: this.toolPolicy,
      getToolContext: () => this.toolContext,
    });

    this.loop = new ReActLoop({
      contextManager: this.contextManager,
      caller,
      tools,
      compactor,
      maxSteps: this.maxSteps,
      isAborted: () => this.aborted,
    });

    // 初始化系统提示词
    const systemPrompt = composeSystemPrompt(config);
    this.contextManager.addMessage({
      role: 'system',
      content: systemPrompt,
    });

    // 恢复：历史消息在 system 之后逐条注入（调用方负责排除 system）
    for (const message of options?.initialMessages ?? []) {
      this.contextManager.addMessage(message);
    }
  }

  /**
   * 应用权限策略的可见性：deny 工具从模型可见清单中移除
   *
   * 判定只按工具名（不带 call）——可见性是静态列表，策略实现必须能在没有 call 时给出结论；
   * 执行前还会带 call 再判一次，防止「判定依赖参数」的策略被绕过（见 ToolOrchestrator）。
   */
  private applyToolPolicy(): void {
    const policy = this.toolPolicy;
    if (!policy) return;
    const names = this.toolManager.getToolNames();
    const allowed = names.filter((name) => {
      const tool = this.toolManager.get(name);
      return decideToolPolicy(policy, toPolicyInput(tool, name)) !== 'deny';
    });
    if (allowed.length === names.length) return;
    this.toolManager.setToolWhitelist(allowed);
    this.logger.info('权限策略已过滤工具可见性', {
      total: names.length,
      allowed: allowed.length,
    });
  }

  /**
   * 发送用户消息，启动 Agent 思考循环
   *
   * 返回 AsyncGenerator：yield 过程事件，return 终局结果 SendResult。
   * 这是 ReAct 模式的核心入口。
   */
  async *run(userMessage: string): AsyncGenerator<AgentEvent, SendResult> {
    this.logger.info('任务开始', { messageLength: userMessage.length, maxSteps: this.maxSteps });

    // run 级取消源：每个 run 独立，避免上一轮中断残留影响下一轮
    const controller = new AbortController();
    this.abortController = controller;
    this.toolContext.signal = controller.signal;
    this.aborted = false;

    try {
      const result = yield* this.loop.run(userMessage);

      // 终局日志：穷尽四态（completed / finished / llmFailed / maxSteps / aborted）
      const ctx: Record<string, unknown> = { status: result.status };
      if ('steps' in result && result.steps !== undefined) ctx.steps = result.steps;
      if ('summary' in result) ctx.summaryLength = result.summary.length;
      if ('message' in result && result.message) ctx.error = result.message;
      this.logger.info('任务终局', ctx);

      return result;
    } finally {
      // 生成器被提前 return / 中断时同样回收，避免取消源跨 run 残留
      this.abortController = null;
      this.toolContext.signal = undefined;
    }
  }

  /** 中断当前执行：置标志位并中断在途 LLM 请求（流挂起时不等下一个事件） */
  abort(): void {
    this.aborted = true;
    // 唤醒所有门控等待（确认 / ask_user），不等宿主回调返回
    this.abortController?.abort();
    // 在途 LLM 请求立即断流
    this.currentRequest?.abort();
  }

  /** 获取对话历史 */
  getHistory(): ChatMessage[] {
    return this.contextManager.getMessages();
  }

  /** 清空对话历史（保留 system prompt） */
  clearHistory(): void {
    this.contextManager.clear();
    // 重新添加系统提示词
    const systemPrompt = composeSystemPrompt(this.config);
    this.contextManager.addMessage({
      role: 'system',
      content: systemPrompt,
    });
  }
}
