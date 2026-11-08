/**
 * ask_user 的界面侧换算
 *
 * 提问内容来自 tool_call_start.arguments（既有事件，不新增 AgentEvent），
 * 这里只做「参数 JSON → 展示结构」与「表单输入 → UserInputResponse」两件纯计算。
 */

import type { UserInputOption, UserInputResponse } from '@code-agent/contracts';

export interface AskUserPayload {
  question: string;
  options: UserInputOption[];
  allowMultiple: boolean;
}

const isOption = (value: unknown): value is UserInputOption => {
  if (!value || typeof value !== 'object') return false;
  const label = (value as { label?: unknown }).label;
  return typeof label === 'string' && label.trim() !== '';
};

/** 解析 ask_user 的参数；非法或尚未拼接完整时返回 null（不弹层） */
export function parseAskUserArguments(argumentsText: string): AskUserPayload | null {
  if (!argumentsText.trim()) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsText);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;

  const { question, options, allowMultiple } = raw as {
    question?: unknown;
    options?: unknown;
    allowMultiple?: unknown;
  };
  if (typeof question !== 'string' || question.trim() === '') return null;

  const validOptions = Array.isArray(options) ? options.filter(isOption) : [];
  return {
    question,
    options: validOptions,
    allowMultiple: validOptions.length > 0 && allowMultiple === true,
  };
}

/**
 * 表单输入 → 回答契约（selected 与 text 二选一）
 *
 * 自由输入优先：用户既选了选项又写了文字时，以文字为准，
 * 避免把「补充说明」误当成选项回填。两者都为空则不可提交。
 */
export function buildAskUserResponse(
  selected: readonly string[],
  text: string,
): UserInputResponse | null {
  const trimmed = text.trim();
  if (trimmed) return { text: trimmed };

  const labels = selected.map((label) => label.trim()).filter(Boolean);
  if (labels.length > 0) return { selected: labels };
  return null;
}
