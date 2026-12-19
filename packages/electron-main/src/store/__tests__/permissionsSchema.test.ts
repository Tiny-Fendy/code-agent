import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS_SCHEMA_VERSION,
  PROTECTED_TOOLS,
  normalizeRules,
  permissionsMigration0to1,
  toPermissionsFile,
} from '../permissionsSchema';

describe('normalizeRules', () => {
  it('去首尾空白、去重并按字典序排序', () => {
    expect(
      normalizeRules({
        allow: [' write_file ', 'read_file', 'write_file', ''],
        deny: [' run_command ', 'run_command'],
      }),
    ).toEqual({
      allow: ['read_file', 'write_file'],
      deny: ['run_command'],
    });
  });

  it('deny 优先：同时出现在两列的工具只留在 deny', () => {
    expect(normalizeRules({ allow: ['a', 'b'], deny: ['b'] })).toEqual({
      allow: ['a'],
      deny: ['b'],
    });
  });

  it('控制流工具不允许进入 deny（finish / ask_user）', () => {
    const rules = normalizeRules({ allow: [], deny: ['finish', 'ask_user', 'run_command'] });
    expect(rules.deny).toEqual(['run_command']);
    expect(PROTECTED_TOOLS).toEqual(expect.arrayContaining(['finish', 'ask_user']));
  });

  it('非数组字段与非字符串条目按空处理，不抛错', () => {
    expect(normalizeRules({ allow: 'read_file', deny: [1, null, {}] })).toEqual({
      allow: [],
      deny: [],
    });
    expect(normalizeRules(null)).toEqual({ allow: [], deny: [] });
  });
});

describe('toPermissionsFile', () => {
  it('写入前规范化并带当前版本号', () => {
    expect(toPermissionsFile({ allow: ['b', ' b ', 'a'], deny: ['a', 'finish'] })).toEqual({
      version: PERMISSIONS_SCHEMA_VERSION,
      allow: ['b'],
      deny: ['a'],
    });
  });
});

describe('permissionsMigration0to1', () => {
  it('无版本文件补 version，并把两列收敛为字符串数组', () => {
    expect(
      permissionsMigration0to1.migrate({
        allow: [' read_file ', 2],
        deny: ['run_command'],
      }),
    ).toEqual({
      version: 1,
      allow: ['read_file'],
      deny: ['run_command'],
    });
  });

  it('非对象输入直接报错，不猜测', () => {
    expect(() => permissionsMigration0to1.migrate([])).toThrow();
  });
});
