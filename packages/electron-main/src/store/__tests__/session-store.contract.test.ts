/**
 * 契约测试装配：同一组用例跑两套 SessionStore 实现
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { InMemorySessionStore } from '@code-agent/agent-core';
import { JsonSessionStore } from '../JsonSessionStore.js';
import { StoragePaths } from '../StoragePaths.js';
import { describeSessionStoreContract } from '../sessionStoreContract.testkit.js';

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describeSessionStoreContract('InMemorySessionStore', () => new InMemorySessionStore());

describeSessionStoreContract('JsonSessionStore', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'code-agent-session-store-'));
  tempDirs.push(dir);
  return new JsonSessionStore({ paths: new StoragePaths(dir) });
});
