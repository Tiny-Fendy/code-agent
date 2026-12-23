import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolManager } from '../ToolManager.js';
import { BaseTool } from '../base.js';

class BombTool extends BaseTool {
  name = 'bomb';
  description = 'test';
  parameters = { type: 'object', properties: {} } as any;
  requiresConfirmation = false;
  readOnly = true;
  destructive = false;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 100_000;
  truncate: 'head' | 'tail' = 'head';
  async execute(): Promise<any> {
    throw new Error('boom');
  }

  protected async run(): Promise<never> {
    throw new Error('boom');
  }
}

class BigContentTool extends BaseTool {
  name: string;
  description = 'test';
  parameters = { type: 'object', properties: {} } as any;
  requiresConfirmation = false;
  readOnly = true;
  destructive = false;
  network = false;
  abortMode: 'race' | 'self' = 'race';
  maxResultSizeChars = 100_000;
  truncate: 'head' | 'tail';
  constructor(
    private readonly content: string,
    name = 'big',
    truncate: 'head' | 'tail' = 'head',
  ) {
    super();
    this.name = name;
    this.truncate = truncate;
  }
  protected async run() {
    return { success: true, content: this.content };
  }
}

describe('ToolManager', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'toolmanager-test-'));
  const tm = new ToolManager(sandbox);
  const ctx = { projectPath: sandbox } as any;

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('构造时自动注册 10 个内置工具', () => {
    const defs = tm.getDefinitions();
    expect(defs).toHaveLength(10);
    const names = defs.map((d) => d.name);
    expect(names).toEqual(
      expect.arrayContaining(['list_dir', 'read_file', 'search_by_regex', 'write_file', 'edit_file', 'run_command', 'finish', 'ask_user', 'todo_write', 'web_fetch']),
    );
  });

  it('definition 均含 name/description 且带 JSON Schema 参数', () => {
    const defs = tm.getDefinitions();
    for (const def of defs) {
      expect(def.name).toBeTruthy();
      expect(def.description).toBeTruthy();
      expect(def.parameters?.type).toBe('object');
    }
  });

  it('内置工具均声明完整元数据，且 toDefinition 不暴露元数据', () => {
    for (const name of tm.getToolNames()) {
      const tool = tm.get(name)!;
      expect(typeof tool.readOnly).toBe('boolean');
      expect(typeof tool.destructive).toBe('boolean');
      expect(typeof tool.network).toBe('boolean');
      expect(typeof tool.requiresConfirmation).toBe('boolean');
      expect(['race', 'self']).toContain(tool.abortMode);
      expect(typeof tool.maxResultSizeChars).toBe('number');
      expect(['head', 'tail']).toContain(tool.truncate);
      expect(
        tool.paramPatterns === undefined || Array.isArray(tool.paramPatterns),
      ).toBe(true);

      expect(Object.keys(tool.toDefinition()).sort()).toEqual([
        'description',
        'name',
        'parameters',
      ]);
    }
  });

  it('run_command 需要确认', () => {
    expect(tm.requiresConfirmation('run_command')).toBe(true);
  });

  it('read_file 不需要确认', () => {
    expect(tm.requiresConfirmation('read_file')).toBe(false);
  });

  it('未知工具确认查询返回 false', () => {
    expect(tm.requiresConfirmation('not_exist')).toBe(false);
  });

  it('执行未知工具返回错误结果', async () => {
    const missing = await tm.execute('not_exist', {}, ctx);
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('not_exist');
  });

  it('工具抛异常被捕获为 ToolResult', async () => {
    tm.register(new BombTool());
    const bombResult = await tm.execute('bomb', {}, ctx);
    expect(bombResult.success).toBe(false);
    expect(bombResult.error).toContain('boom');
    expect(tm.getDefinitions()).toHaveLength(11);
  });

  it('超过 100KB 的工具结果在出口截断，保留头部', async () => {
    const manager = new ToolManager(sandbox);
    manager.register(new BigContentTool('A'.repeat(120_000) + 'B'.repeat(20_000)));
    const result = await manager.execute('big', {}, ctx);
    expect(result.content.length).toBeLessThanOrEqual(100_000);
    expect(result.content.startsWith('A')).toBe(true);
    expect(result.content).toContain('已截断');
    expect(result.content).not.toContain('B');
  });

  it('截断方向由工具元数据 truncate 决定', async () => {
    const manager = new ToolManager(sandbox);
    manager.register(
      new BigContentTool('H'.repeat(120_000) + 'TAIL_MARK', 'head_tool', 'head'),
    );
    manager.register(
      new BigContentTool('HEAD_MARK' + 'T'.repeat(120_000), 'tail_tool', 'tail'),
    );

    const head = await manager.execute('head_tool', {}, ctx);
    expect(head.content.startsWith('H')).toBe(true);
    expect(head.content).not.toContain('TAIL_MARK');

    const tail = await manager.execute('tail_tool', {}, ctx);
    expect(tail.content.endsWith('T')).toBe(true);
    expect(tail.content).not.toContain('HEAD_MARK');
  });

  it('run_command 超限时保留尾部（退出码/汇总在末尾）', async () => {
    const manager = new ToolManager(sandbox);
    manager.register(
      new BigContentTool('A'.repeat(120_000) + 'EXIT_CODE=0', 'run_command', 'tail'),
    );
    const result = await manager.execute('run_command', {}, ctx);
    expect(result.content.length).toBeLessThanOrEqual(100_000);
    expect(result.content.endsWith('EXIT_CODE=0')).toBe(true);
    expect(result.content).toContain('已截断');
  });

  describe('工具白名单', () => {
    const PLAN_TOOLS = [
      'ask_user',
      'finish',
      'list_dir',
      'read_file',
      'search_by_regex',
      'todo_write',
      'web_fetch',
    ];

    it('plan 白名单只含只读工具，排除写工具与 run_command', () => {
      const manager = new ToolManager(sandbox);
      const plan = manager.getWhitelist('plan').sort();
      expect(plan).toEqual(PLAN_TOOLS);
      expect(plan).not.toContain('write_file');
      expect(plan).not.toContain('edit_file');
      expect(plan).not.toContain('run_command');
    });

    it('build 白名单为全部内置工具', () => {
      const manager = new ToolManager(sandbox);
      const build = manager.getWhitelist('build').sort();
      expect(build).toHaveLength(10);
      expect(build).toEqual(
        [
          ...PLAN_TOOLS,
          'edit_file',
          'run_command',
          'write_file',
        ].sort(),
      );
    });

    it('应用 plan 白名单后：定义不可见、执行被拒、确认跳过', async () => {
      const manager = new ToolManager(sandbox);
      manager.setToolWhitelist(manager.getWhitelist('plan'));

      const names = manager.getDefinitions().map((def) => def.name);
      expect(names).toHaveLength(PLAN_TOOLS.length);
      expect(names).not.toContain('write_file');
      expect(manager.getToolNames()).not.toContain('edit_file');
      expect(manager.isToolAllowed('read_file')).toBe(true);
      expect(manager.isToolAllowed('write_file')).toBe(false);

      // 白名单外工具直接拒绝，不再走确认
      expect(manager.requiresConfirmation('write_file')).toBe(false);
      const denied = await manager.execute(
        'write_file',
        { file_path: 'a.txt', content: 'x' },
        ctx,
      );
      expect(denied.success).toBe(false);
      expect(denied.error).toContain('不可用');
    });

    it('setToolWhitelist(null) 取消限制', () => {
      const manager = new ToolManager(sandbox);
      manager.setToolWhitelist(['read_file']);
      expect(manager.getDefinitions()).toHaveLength(1);

      manager.setToolWhitelist(null);
      expect(manager.getDefinitions()).toHaveLength(10);
    });
  });
});
