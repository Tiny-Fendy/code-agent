/**
 * truncate 单元测试（Task 2，spec F10）
 *
 * 覆盖：二进制占位 / ≤2048 保留结构 / 超长截断 / 循环引用退化 / 不可序列化值
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncate } from '../../src/inspector/core/truncate';

test('ArrayBuffer 显示占位而不 stringify', () => {
  assert.equal(truncate(new ArrayBuffer(8)), '[Binary len=8]');
});

test('TypedArray / Buffer 显示 [TypedArray len=N]', () => {
  assert.equal(truncate(new Uint8Array(16)), '[TypedArray len=16]');
  assert.equal(truncate(Buffer.from('abc')), '[TypedArray len=3]');
});

test('普通对象 / 简单类型经 JSON 往返后保留原结构', () => {
  assert.deepEqual(truncate({ a: 1, b: ['x'] }), { a: 1, b: ['x'] });
  assert.equal(truncate('hi'), 'hi');
  assert.equal(truncate(42), 42);
  assert.equal(truncate(null), null);
});

test('超长文本截断为序列化文本前 2048 + …[truncated]', () => {
  const long = 'x'.repeat(3000);
  const out = truncate(long);
  const serialized = JSON.stringify(long);
  assert.equal(out.length, 2048 + '…[truncated]'.length);
  assert.ok(out.startsWith(serialized.slice(0, 2048)));
  assert.ok(out.endsWith('…[truncated]'));
});

test('循环引用退化为 String(value) 前 256 字符', () => {
  const cyclic: Record<string, unknown> = { name: 'c' };
  cyclic.self = cyclic;
  const out = truncate(cyclic);
  assert.equal(out, String(cyclic).slice(0, 256));
  assert.equal(out.length, '[object Object]'.length);
});

test('BigInt 不可序列化时同样退化', () => {
  assert.equal(truncate(10n), '10');
});
