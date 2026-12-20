import type { PermissionRules } from '@code-agent/contracts';
import { describe, expect, it } from 'vitest';
import { PermissionsToolPolicy } from '../PermissionsToolPolicy';

const tool = (name: string) => ({
  name,
  readOnly: false,
  destructive: false,
  requiresConfirmation: true,
});

describe('PermissionsToolPolicy', () => {
  it('deny 优先：同时出现在两列时判定为 deny', () => {
    const policy = new PermissionsToolPolicy(() => ({
      allow: ['run_command'],
      deny: ['run_command'],
    }));

    expect(policy.decide(tool('run_command'))).toBe('deny');
  });

  it('allow 命中跳过确认，未命中按 ask', () => {
    const policy = new PermissionsToolPolicy(() => ({
      allow: ['read_file'],
      deny: [],
    }));

    expect(policy.decide(tool('read_file'))).toBe('allow');
    expect(policy.decide(tool('write_file'))).toBe('ask');
  });

  it('每次判定读取当前规则：保存后立即影响确认与拒绝', () => {
    let rules: PermissionRules = { allow: [], deny: [] };
    const policy = new PermissionsToolPolicy(() => rules);

    expect(policy.decide(tool('run_command'))).toBe('ask');

    rules = { allow: ['run_command'], deny: [] };
    expect(policy.decide(tool('run_command'))).toBe('allow');

    rules = { allow: [], deny: ['run_command'] };
    expect(policy.decide(tool('run_command'))).toBe('deny');
  });
});
