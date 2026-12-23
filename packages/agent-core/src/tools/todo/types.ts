/**
 * 任务清单的数据结构与规范化
 *
 * 清单是**会话级**资产：跨 Run 保留、重启恢复，不写入项目工作区。
 * 工具、内核（从事件流派生状态）与 UI 共用同一份类型与规范化逻辑，
 * 避免三处各写一套 trim / 过滤规则导致状态漂移。
 */

/** 任务状态（与 Claude Code 的 todo 语义一致：同一时刻至多一项进行中） */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** 清单中的一条任务 */
export interface TodoItem {
  /** 任务描述（已 trim，非空） */
  content: string;
  status: TodoStatus;
}

/** 合法状态取值（工具 schema 与解析校验共用） */
export const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed'];

/** 单次提交的清单条数上限 */
export const TODO_MAX_ITEMS = 20;

/**
 * 规范化清单：trim 描述、丢弃空描述，保持原顺序
 *
 * 空清单合法——模型用它表示"任务已全部清空"。
 */
export function normalizeTodos(items: readonly TodoItem[]): TodoItem[] {
  const result: TodoItem[] = [];
  for (const item of items) {
    const content = item.content.trim();
    if (!content) continue;
    result.push({ content, status: item.status });
  }
  return result;
}

/** 判断任意值是否为合法状态 */
export function isTodoStatus(value: unknown): value is TodoStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed';
}

/**
 * 把不可信的原始参数（LLM 输出 / 事件透传）解析成清单
 *
 * 形状不合法返回 null（调用方按「不更新」处理），而不是抛错：
 * 事件流里的参数本来就不该让内核崩掉。
 */
export function parseTodoItems(raw: unknown): TodoItem[] | null {
  if (!Array.isArray(raw)) return null;
  const items: TodoItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { content, status } = entry as { content?: unknown; status?: unknown };
    if (typeof content !== 'string' || !isTodoStatus(status)) return null;
    items.push({ content, status });
  }
  return normalizeTodos(items);
}
