import Type from 'typebox';
import { BaseTool } from '../base.js';
import type { ToolResult, ToolContext } from '../../types.js';
import { TODO_MAX_ITEMS, TODO_STATUSES, normalizeTodos } from './types.js';

/** 参数 schema：唯一事实来源（状态枚举与合法取值同源） */
const todoWriteParams = Type.Object({
  todos: Type.Array(
    Type.Object({
      content: Type.String({
        minLength: 1,
        description: '任务描述，一句话说清要做什么',
      }),
      status: Type.Union(
        TODO_STATUSES.map((status) => Type.Literal(status)),
        { description: 'pending 待办 / in_progress 进行中 / completed 已完成' },
      ),
    }),
    {
      maxItems: TODO_MAX_ITEMS,
      description: '完整任务清单（全量替换，不是增量追加）',
    },
  ),
});

/** 状态标记：回显给 LLM 的清单文本用 */
const STATUS_MARK: Record<(typeof TODO_STATUSES)[number], string> = {
  pending: ' ',
  in_progress: '~',
  completed: 'x',
};

/**
 * todo_write 工具：维护本轮任务的清单
 *
 * 语义是**全量替换**：模型每次提交完整清单，空数组表示清空。
 * 为什么不做增量（add / update / remove）：增量在长任务里极易漂移
 * （重复项、状态与描述不匹配），全量提交是幂等的，重放也不会出岔子。
 *
 * 工具本身是纯函数：只校验并回显，清单状态与落盘由 Session 从事件流派生
 * （见 Session 的 todo 派生逻辑），因此 readOnly 为 true、plan 模式同样可用。
 */
export class TodoWriteTool extends BaseTool<typeof todoWriteParams> {
  name = 'todo_write';
  description =
    '维护当前任务清单：提交完整清单（全量替换），用于把多步任务的进度显式化。开始新任务前先拆成 3-7 项；每完成一项就把该项标为 completed；同一时刻至多一项 in_progress。空数组表示清空清单。';
  readonly parameters = todoWriteParams;
  requiresConfirmation = false;
  readOnly = true;
  destructive = false;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 100_000;
  truncate: 'head' | 'tail' = 'head';

  protected async run(
    params: Type.Static<typeof todoWriteParams>,
    _context: ToolContext,
  ): Promise<ToolResult> {
    const todos = normalizeTodos(params.todos);
    const done = todos.filter((todo) => todo.status === 'completed').length;
    const doing = todos.filter((todo) => todo.status === 'in_progress').length;

    if (todos.length === 0) {
      return this.success('任务清单已清空');
    }
    if (doing > 1) {
      // 不阻断执行，但把问题回灌给模型：并行两项 in_progress 会让 UI 进度失真
      return this.error('同一时刻只允许一项 in_progress，请把其余项改为 pending');
    }

    const lines = todos.map(
      (todo) => `- [${STATUS_MARK[todo.status]}] ${todo.content}`,
    );
    return this.success(
      [`任务清单（共 ${todos.length} 项：${done} 完成 / ${doing} 进行中）`, ...lines].join('\n'),
    );
  }
}
