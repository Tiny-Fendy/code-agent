/**
 * 工具管理器
 *
 * 负责工具的注册、查找和执行调度。
 * Agent 不直接操作单个工具，而是通过 ToolManager 统一调度。
 *
 * 内置工具在构造时自动注册；外部可通过 register() 追加自定义工具。
 */

import type { Tool } from './base.js';
import type { ToolDefinition, ToolResult, ToolContext, Logger } from '../types.js';
import { NullLogger } from '../logging/NullLogger.js';
import { generateToolWhitelist } from './toolProfiles.js';
import type { AgentMode } from './toolProfiles.js';
import {
  ListDirTool,
  ReadFileTool,
  SearchByRegexTool,
  WriteFileTool,
  EditFileTool,
} from './file/index.js';
import { RunCommandTool } from './shell/index.js';
import { FinishTool } from './finish/index.js';
import { AskUserTool } from './ask-user/index.js';
import { TodoWriteTool } from './todo/index.js';
import { WebFetchTool } from './web-fetch/index.js';
import { FileRevisionTracker } from './support/FileRevisionTracker.js';

/** 工具结果统一截断上限（字符）：超过后进入上下文前只保留一段 */
const TOOL_RESULT_MAX_CHARS = 100_000;

export class ToolManager {
  private tools = new Map<string, Tool>();
  /** 模型可见/可执行的白名单；null 表示不限制 */
  private whitelist: Set<string> | null = null;
  /** 读写工具共享的修订基线：读后外部修改会在写前被拦截 */
  private readonly revisions = new FileRevisionTracker();
  private readonly logger: Logger;

  constructor(projectPath: string, logger: Logger = new NullLogger()) {
    this.logger = logger;
    this.registerAll(this.createBuiltinTools(projectPath));
  }

  /** 内置工具清单：新增内置工具只需在这里加一行 */
  private createBuiltinTools(projectPath: string): Tool[] {
    return [
      new ListDirTool(projectPath),
      new ReadFileTool(projectPath, this.revisions),
      new SearchByRegexTool(projectPath),
      new WriteFileTool(projectPath, this.revisions),
      new EditFileTool(projectPath, this.revisions),
      new RunCommandTool(projectPath),
      new FinishTool(),
      new AskUserTool(),
      new TodoWriteTool(),
      new WebFetchTool(),
    ];
  }

  /** 注册工具（外部注册自定义工具的入口） */
  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  /** 批量注册 */
  registerAll(tools: Tool[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  /** 获取所有工具的 schema 列表（传给 LLM）；白名单外工具不出现 */
  getDefinitions(): ToolDefinition[] {
    return Array.from(this.tools.values())
      .filter((tool) => this.isToolAllowed(tool.name))
      .map(tool => tool.toDefinition());
  }

  /** 查找工具（不受白名单限制，供内核读取元数据） */
  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** 获取当前可见的工具名 */
  getToolNames(): string[] {
    return Array.from(this.tools.keys()).filter((name) => this.isToolAllowed(name));
  }

  /** 生成指定模式的工具白名单（只生成，不应用） */
  getWhitelist(mode: AgentMode): string[] {
    return generateToolWhitelist(Array.from(this.tools.values()), mode);
  }

  /** 全部已注册工具名（不受白名单影响，供内核重新计算可见性） */
  getAllToolNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * 设置模型可见 / 可执行的工具白名单；传 null 取消限制
   *
   * 过滤同时作用于 getDefinitions()（模型不可见）与 execute()（防绕过）。
   */
  setToolWhitelist(names: Iterable<string> | null): void {
    this.whitelist = names === null ? null : new Set(names);
  }

  /** 当前白名单是否允许该工具 */
  isToolAllowed(name: string): boolean {
    return this.whitelist === null || this.whitelist.has(name);
  }

  /**
   * 执行工具调用
   *
   * 统一的错误处理：工具执行异常不会让整个 Agent 崩溃，而是返回错误结果，
   * Agent 会把错误信息回灌给 LLM，让它自己调整。
   */
  async execute(
    toolName: string,
    params: Record<string, any>,
    context: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(toolName);

    if (!tool || !this.isToolAllowed(toolName)) {
      this.logger.warn('工具未找到', { tool: toolName });
      return {
        success: false,
        content: '',
        error: `工具 "${toolName}" 不存在或当前模式不可用，可用工具: ${this.getToolNames().join(', ')}`,
      };
    }

    try {
      const result = await tool.execute(params, context);
      return this.clampResult(toolName, result);
    } catch (err) {
      this.logger.error('工具执行异常', { tool: toolName, error: (err as Error).message });
      return {
        success: false,
        content: '',
        error: `工具 "${toolName}" 执行失败: ${(err as Error).message}`,
      };
    }
  }

  /**
   * 工具结果出口截断（唯一截断点）
   *
   * 保留方向由被调用工具声明的 truncate 决定（找不到工具时按头部）；
   * 绝对上限仍是内核常量，不随工具的 maxResultSizeChars 变化。
   */
  private clampResult(toolName: string, result: ToolResult): ToolResult {
    const content = result.content;
    if (content.length <= TOOL_RESULT_MAX_CHARS) return result;

    const keep = this.tools.get(toolName)?.truncate ?? 'head';
    const omitted = content.length - TOOL_RESULT_MAX_CHARS;
    const marker = `\n...[已截断 ${omitted} 字符]...\n`;
    const keptChars = TOOL_RESULT_MAX_CHARS - marker.length;
    const truncated = keep === 'tail'
      ? marker + content.slice(content.length - keptChars)
      : content.slice(0, keptChars) + marker;

    this.logger.warn('工具结果超限截断', {
      tool: toolName,
      length: content.length,
      limit: TOOL_RESULT_MAX_CHARS,
      keep,
    });
    return { ...result, content: truncated };
  }

  /** 检查工具是否需要用户确认；白名单外工具直接拒绝，无需确认 */
  requiresConfirmation(toolName: string): boolean {
    const tool = this.tools.get(toolName);
    return tool !== undefined && this.isToolAllowed(toolName) && tool.requiresConfirmation;
  }

  /** 工具是否为破坏性（无法通过回滚撤销）：未注册的工具按非破坏性处理 */
  isDestructive(toolName: string): boolean {
    const tool = this.tools.get(toolName);
    return tool !== undefined && this.isToolAllowed(toolName) && tool.destructive;
  }
}
