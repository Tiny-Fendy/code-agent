/**
 * todo_write 工具：全量替换语义、状态校验与回显格式
 */

import { describe, expect, it } from 'vitest';
import { TodoWriteTool } from '../TodoWriteTool.js';
import { TODO_MAX_ITEMS, parseTodoItems } from '../types.js';
import { NullLogger } from '../../../logging/index.js';

const tool = new TodoWriteTool();
const context = { projectPath: '/tmp/project', logger: new NullLogger() };

describe('TodoWriteTool', () => {
  it('元数据：只读、无需确认、不联网（plan 模式应可见）', () => {
    expect(tool.readOnly).toBe(true);
    expect(tool.requiresConfirmation).toBe(false);
    expect(tool.destructive).toBe(false);
    expect(tool.network).toBe(false);
  });

  it('提交清单后回显条数与逐项状态', async () => {
    const result = await tool.execute(
      {
        todos: [
          { content: '读代码', status: 'completed' },
          { content: '改实现', status: 'in_progress' },
          { content: '跑测试', status: 'pending' },
        ],
      },
      context,
    );

    expect(result.success).toBe(true);
    expect(result.content).toContain('共 3 项：1 完成 / 1 进行中');
    expect(result.content).toContain('- [x] 读代码');
    expect(result.content).toContain('- [~] 改实现');
    expect(result.content).toContain('- [ ] 跑测试');
  });

  it('空数组表示清空清单', async () => {
    const result = await tool.execute({ todos: [] }, context);

    expect(result.success).toBe(true);
    expect(result.content).toContain('已清空');
  });

  it('两条 in_progress 被拒绝（避免 UI 进度失真）', async () => {
    const result = await tool.execute(
      {
        todos: [
          { content: 'A', status: 'in_progress' },
          { content: 'B', status: 'in_progress' },
        ],
      },
      context,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('只允许一项 in_progress');
  });

  it('非法状态被 schema 拦截', async () => {
    const result = await tool.execute(
      // 故意构造越界状态
      { todos: [{ content: 'A', status: 'done' }] },
      context,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('参数校验失败');
  });

  it('超过条数上限被 schema 拦截', async () => {
    const todos = Array.from({ length: TODO_MAX_ITEMS + 1 }, (_, i) => ({
      content: `任务 ${i}`,
      status: 'pending' as const,
    }));

    const result = await tool.execute({ todos }, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('参数校验失败');
  });
});

describe('parseTodoItems', () => {
  it('规范化空白描述并丢弃空项', () => {
    expect(
      parseTodoItems([
        { content: '  读代码  ', status: 'completed' },
        { content: '   ', status: 'pending' },
      ]),
    ).toEqual([{ content: '读代码', status: 'completed' }]);
  });

  it('形状不合法返回 null（事件流不接受脏数据）', () => {
    expect(parseTodoItems(null)).toBeNull();
    expect(parseTodoItems({ todos: [] })).toBeNull();
    expect(parseTodoItems([{ content: 'A', status: 'done' }])).toBeNull();
    expect(parseTodoItems([{ content: 1, status: 'pending' }])).toBeNull();
  });
});
