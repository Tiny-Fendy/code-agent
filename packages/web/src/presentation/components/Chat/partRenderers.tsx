/**
 * 片段渲染注册表
 *
 * 每种片段类型注册一个视图组件，消息容器只按 kind 分派。
 * 新增片段类型时：在 PartKind 里加一个 kind，再在 renderers 里补一条即可，
 * 消息容器与样式无需改动。
 */

import type { MessageRole, PartKind, PartSnapshot } from '@/domain/conversation';
import TextPartView from './parts/TextPartView';
import ToolCallPartView from './parts/ToolCallPartView';

export interface PartRenderContext {
  /** 同一种片段在不同角色下可能有不同呈现（用户纯文本 / 助手 Markdown） */
  role: MessageRole;
  /** 片段所属消息是否仍在流式中 */
  streaming: boolean;
}

type RendererFor<K extends PartKind> = (
  part: Extract<PartSnapshot, { kind: K }>,
  ctx: PartRenderContext,
) => React.ReactNode;

const renderers: { [K in PartKind]: RendererFor<K> } = {
  text: (part, ctx) => <TextPartView text={part.text} plain={ctx.role === 'user'} />,
  toolCall: (part) => <ToolCallPartView toolCall={part.toolCall} />,
};

/** 按 kind 分派到对应视图（唯一一次类型收窄断言，注册表本身逐 kind 类型安全） */
export function renderPart(part: PartSnapshot, ctx: PartRenderContext): React.ReactNode {
  const renderer = renderers[part.kind] as RendererFor<PartKind>;
  return renderer(part, ctx);
}

/** 列表 key：工具片段用稳定 id，文本片段按位置（文本无 id） */
export function partKey(part: PartSnapshot, index: number): string {
  return part.kind === 'toolCall' ? `tool:${part.toolCall.id}` : `text:${index}`;
}
