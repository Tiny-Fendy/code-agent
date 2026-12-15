/**
 * 写前快照与 `Run.changeSet`
 *
 * 契约：写工具 `tool_call_start` 时先经 `SnapshotPort.capture` 备份（在工具真正执行前），
 * 写入成功后把文件计入 `changeSet.files`；端口缺失 / 初始化失败 / 备份失败都不得阻断本轮，
 * 备份失败的文件不计入变更集（否则回滚会误删）。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeProvider, collect, createHarness } from '../../../testkit/session.js';
import { LLMEventType } from '../../llm/LLMProvider.js';
import type { SessionScope } from '../types.js';
import type { SnapshotPort } from '../ports.js';

/** 首轮写指定文件，第二轮收尾 */
function writeScript(filePath: string): FakeProvider {
  return new FakeProvider(async function* (callIndex) {
    if (callIndex === 0) {
      yield {
        type: LLMEventType.MessageComplete,
        data: {
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-write',
                name: 'write_file',
                arguments: { file_path: filePath, content: 'hi' },
              },
            ],
          },
          step: 1,
        },
      };
      return;
    }
    yield {
      type: LLMEventType.MessageComplete,
      data: { message: { role: 'assistant', content: '完成' }, step: 1 },
    };
  });
}

describe('Session 变更快照', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'session-snapshot-'));
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  /** 建会话并注入快照端口 */
  async function run(filePath: string, snapshot?: SnapshotPort) {
    const h = createHarness();
    const scope: SessionScope = { ...h.scope, workspace };
    const session = await h.create({
      scope,
      ports: { ...h.ports, ...(snapshot ? { snapshot } : {}) },
    });
    h.useProvider(session, writeScript(filePath));
    const { result } = await collect(session.startRun('写个文件'));
    const loaded = await h.store.load(session.id);
    return { session, result, record: loaded.runs[0]! };
  }

  it('写入成功：备份发生在本轮执行前，changeSet 随终局与落盘返回', async () => {
    const existedAtCapture: boolean[] = [];
    const port: SnapshotPort = {
      async begin(_sessionId, runId) {
        return `snap-${runId}`;
      },
      async capture(_sessionId, _snapshotId, relativePath) {
        try {
          await fs.stat(path.join(workspace, relativePath));
          existedAtCapture.push(true);
        } catch {
          existedAtCapture.push(false);
        }
      },
    };

    const { result, record } = await run('out.txt', port);
    expect(existedAtCapture).toEqual([false]);
    const expected = { snapshotId: `snap-${result.runId}`, files: ['out.txt'] };
    expect(result.changeSet).toEqual(expected);
    expect(record.changeSet).toEqual(expected);
    expect(record.outcome).toMatchObject({ status: 'completed' });
  });

  it('写入失败（路径被拒绝）：备份仍发生，但不产生 changeSet', async () => {
    const captured: string[] = [];
    const port: SnapshotPort = {
      async begin(_sessionId, runId) {
        return runId;
      },
      async capture(_sessionId, _snapshotId, relativePath) {
        captured.push(relativePath);
      },
    };

    const { result, record } = await run('.agent/state.json', port);

    expect(captured).toEqual(['.agent/state.json']);
    expect(result.filesChanged).toBeUndefined();
    expect(result.changeSet).toBeUndefined();
    expect(record.changeSet).toBeUndefined();
  });

  it('快照初始化失败：本轮照常完成，不记录变更集', async () => {
    const port: SnapshotPort = {
      async begin() {
        throw new Error('disk full');
      },
      async capture() {
        throw new Error('不应被调用');
      },
    };

    const { result, record } = await run('out.txt', port);

    expect(result.outcome).toMatchObject({ status: 'completed' });
    expect(result.changeSet).toBeUndefined();
    expect(record.changeSet).toBeUndefined();
    // 写入本身仍然成功
    expect(result.filesChanged).toBe(true);
  });

  it('备份失败的文件不计入变更集，但 filesChanged 仍为真', async () => {
    const port: SnapshotPort = {
      async begin(_sessionId, runId) {
        return runId;
      },
      async capture() {
        throw new Error('copy failed');
      },
    };

    const { result, record } = await run('out.txt', port);

    expect(result.filesChanged).toBe(true);
    expect(result.changeSet).toBeUndefined();
    expect(record.changeSet).toBeUndefined();
  });

  it('未注入快照端口：行为与第六期一致', async () => {
    const { result, record } = await run('out.txt');

    expect(result.filesChanged).toBe(true);
    expect(result.changeSet).toBeUndefined();
    expect(record.changeSet).toBeUndefined();
  });
});
