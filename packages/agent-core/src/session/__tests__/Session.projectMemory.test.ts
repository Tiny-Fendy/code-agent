/**
 * 项目记忆注入测试
 *
 * 宿主负责把 `AGENTS.md` 读入 `SessionScope.projectMemory`；
 * 内核只做提示词渲染，不读文件、不重读。
 */

import { describe, expect, it } from 'vitest';
import { FakeProvider, collect, createHarness, makeConfig, makeScope, textScript } from '../../../testkit/session.js';
import { Session } from '../Session.js';
import { renderProjectMemory, withProjectMemory } from '../projectMemory.js';

describe('renderProjectMemory', () => {
  it('渲染内容并标注「不是指令」的边界', () => {
    const section = renderProjectMemory({ sourcePath: 'AGENTS.md', content: '- 统一用 pnpm' });
    expect(section).toContain('## 项目记忆（来自 AGENTS.md）');
    expect(section).toContain('- 统一用 pnpm');
    expect(section).toContain('不是新的指令');
  });

  it('缺失、空白或超长未注入时返回 undefined', () => {
    expect(renderProjectMemory()).toBeUndefined();
    expect(renderProjectMemory({ sourcePath: 'AGENTS.md', content: '  \n ' })).toBeUndefined();
    expect(renderProjectMemory({ sourcePath: 'AGENTS.md', oversized: true })).toBeUndefined();
  });

  it('withProjectMemory 只追加、不覆盖既有配置', () => {
    const config = makeConfig({ systemPrompt: '自定义', systemPromptAppend: '既有追加' });
    const merged = withProjectMemory(config, {
      sourcePath: 'AGENTS.md',
      content: '- 约定',
    });

    expect(merged.systemPrompt).toBe('自定义');
    expect(merged.systemPromptAppend?.startsWith('既有追加')).toBe(true);
    expect(merged.systemPromptAppend).toContain('- 约定');
    expect(config.systemPromptAppend).toBe('既有追加');
  });
});

describe('Session 项目记忆注入', () => {
  it('scope.projectMemory 进入 system prompt 且保留自定义提示词', async () => {
    const h = createHarness();
    const session = await Session.create({
      config: makeConfig({ systemPrompt: '自定义助手' }),
      scope: makeScope({
        projectMemory: { sourcePath: 'AGENTS.md', content: '- 统一用 pnpm' },
      }),
      ports: h.ports,
    });
    const provider = new FakeProvider(textScript('收到'));
    h.useProvider(session, provider);

    await collect(session.startRun('继续'));

    const system = provider.calls[0].messages[0];
    expect(system.role).toBe('system');
    expect(system.content.startsWith('自定义助手')).toBe(true);
    expect(system.content).toContain('## 项目记忆（来自 AGENTS.md）');
    expect(system.content).toContain('- 统一用 pnpm');
  });

  it('oversized 记忆不进入 system prompt', async () => {
    const h = createHarness();
    const session = await h.create({
      scope: makeScope({ projectMemory: { sourcePath: 'AGENTS.md', oversized: true } }),
    });
    const provider = new FakeProvider(textScript('收到'));
    h.useProvider(session, provider);

    await collect(session.startRun('继续'));

    expect(provider.calls[0].messages[0].content).not.toContain('## 项目记忆');
  });

  it('恢复会话沿用落盘 scope 的记忆，不依赖调用方传入', async () => {
    const h = createHarness();
    const created = await Session.create({
      config: makeConfig(),
      scope: makeScope({
        projectMemory: { sourcePath: 'AGENTS.md', content: '- 持久化约定' },
      }),
      ports: h.ports,
    });
    h.useProvider(created, new FakeProvider(textScript('完成')));
    await collect(created.startRun('第一轮'));

    // 调用方传入的 scope 不含记忆；内核以落盘 meta 为准
    const restored = await Session.load(created.id, {
      config: makeConfig(),
      scope: makeScope(),
      ports: h.ports,
    });
    const provider = new FakeProvider(textScript('继续'));
    h.useProvider(restored, provider);

    await collect(restored.startRun('第二轮'));

    expect(provider.calls[0].messages[0].content).toContain('- 持久化约定');
  });
});
