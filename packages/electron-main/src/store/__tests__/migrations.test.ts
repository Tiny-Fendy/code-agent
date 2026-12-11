/**
 * schema 与 migration 单测
 *
 * 只验证纯函数：版本识别、0 → 1 迁移、消息稳定 id、链校验。
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS,
  MigrationError,
  baselineMigration,
  detectSchemaVersion,
  runMigrations,
} from '../migrations.js';
import type { Migration } from '../migrations.js';
import { STORAGE_SCHEMA_VERSION, toStoredMessages } from '../schema.js';

describe('detectSchemaVersion', () => {
  it('无版本字段视为 0', () => {
    expect(detectSchemaVersion({ runId: 't-1' })).toBe(0);
    expect(detectSchemaVersion({})).toBe(0);
    expect(detectSchemaVersion(null)).toBe(0);
  });

  it('显式版本原样返回', () => {
    expect(detectSchemaVersion({ version: 1 })).toBe(1);
  });

  it('非法版本直接报错，不猜测', () => {
    for (const version of ['1', -1, 1.5, Number.NaN]) {
      expect(() => detectSchemaVersion({ version })).toThrow(MigrationError);
    }
  });
});

describe('0 → 1 迁移', () => {
  it('无版本旧文件补 version 并保持业务字段', () => {
    const result = runMigrations<{ version: number; runId: string }>({
      runId: 't-1',
      index: 1,
      input: 'hi',
      messages: [],
      startedAt: 100,
    });

    expect(result.fromVersion).toBe(0);
    expect(result.toVersion).toBe(STORAGE_SCHEMA_VERSION);
    expect(result.applied).toEqual(['0→1']);
    expect(result.value).toMatchObject({ version: 1, runId: 't-1' });
  });

  it('消息缺 id 时按 runId 与序号补齐，已有 id 保持不变', () => {
    const result = runMigrations<{ messages: { id: string; content: string }[] }>({
      runId: 't-9',
      messages: [
        { role: 'user', content: 'a' },
        { id: 'keep-me', role: 'assistant', content: 'b' },
      ],
    });

    expect(result.value.messages.map((message) => message.id)).toEqual([
      't-9:m1',
      'keep-me',
    ]);
  });

  it('已是 v1 的文档不做任何迁移', () => {
    const doc = { version: 1, runId: 't-1' };
    const result = runMigrations(doc);
    expect(result.applied).toEqual([]);
    expect(result.value).toBe(doc);
  });

  it('非对象输入明确报错', () => {
    expect(() => baselineMigration.migrate(null)).toThrow(MigrationError);
    expect(() => baselineMigration.migrate([1, 2])).toThrow(MigrationError);
  });

  it('messages 含非对象元素时报错', () => {
    expect(() => runMigrations({ runId: 't-1', messages: ['oops'] })).toThrow(
      MigrationError,
    );
  });
});

describe('迁移链校验', () => {
  const forward: Migration = {
    from: 1,
    to: 2,
    description: 'v1 → v2（测试）',
    migrate: (input) => ({ ...(input as object), version: 2 }),
  };

  it('按 from 顺序连续执行', () => {
    const result = runMigrations({ version: 0 }, [...DEFAULT_MIGRATIONS, forward], 2);
    expect(result.applied).toEqual(['0→1', '1→2']);
    expect(result.toVersion).toBe(2);
  });

  it('文档版本高于目标版本拒绝降级', () => {
    expect(() => runMigrations({ version: 2 }, DEFAULT_MIGRATIONS, 1)).toThrow(
      /拒绝降级/,
    );
  });

  it('链缺失时报错', () => {
    expect(() => runMigrations({ version: 0 }, [forward], 2)).toThrow(/缺少/);
  });

  it('重复起点与非法区间报错', () => {
    expect(() =>
      runMigrations({ version: 0 }, [...DEFAULT_MIGRATIONS, baselineMigration]),
    ).toThrow(/重复/);

    expect(() =>
      runMigrations({ version: 0 }, [
        { from: 0, to: 0, description: 'bad', migrate: (input) => input },
      ]),
    ).toThrow(/区间非法/);
  });

  it('迁移未同步 version 时报错', () => {
    const forgetful: Migration = {
      from: 1,
      to: 2,
      description: '忘了写 version',
      migrate: (input) => ({ ...(input as object) }),
    };
    expect(() => runMigrations({ version: 1 }, [forgetful], 2)).toThrow(/version/);
  });
});

describe('toStoredMessages', () => {
  it('按 runId 与序号生成稳定 id', () => {
    const messages = [
      { role: 'user' as const, content: 'a' },
      { role: 'assistant' as const, content: 'b' },
    ];
    const first = toStoredMessages('t-1', messages);
    const second = toStoredMessages('t-1', messages);

    expect(first.map((message) => message.id)).toEqual(['t-1:m1', 't-1:m2']);
    expect(second).toEqual(first);
    expect(first[0]?.content).toBe('a');
  });
});
