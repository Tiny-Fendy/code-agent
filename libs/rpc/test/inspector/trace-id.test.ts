/**
 * createTraceId 单元测试（Task 2，D14）
 *
 * 形状为 UUID v4；连续生成不重复；不依赖 node:crypto。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTraceId } from '../../src/inspector/core/trace-id';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('生成 UUID v4 形状的 traceId', () => {
  const id = createTraceId();
  assert.match(id, UUID_V4_RE);
});

test('连续生成的 traceId 互不相同', () => {
  const ids = new Set(Array.from({ length: 100 }, () => createTraceId()));
  assert.equal(ids.size, 100);
});
