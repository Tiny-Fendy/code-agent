/**
 * 面板视图纯逻辑单测（Task 6 / D17）
 *
 * 逻辑以 JS 源码形式提供（面板内联与测试同源），此处用 Function 求值后断言。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VIEW_MODEL_JS } from '../../src/inspector/panel/view-model';
import type { RpcTraceEvent } from '../../src/inspector/types';

interface ViewModelApi {
  rpcFormatTime(ts: number): string;
  rpcStatusOf(ev: RpcTraceEvent): string;
  rpcIsStreamPhase(ev: RpcTraceEvent): boolean;
  rpcMatchesFilter(
    ev: RpcTraceEvent,
    filter: {
      service?: string;
      method?: string;
      status?: string;
      minDuration?: number;
      windowId?: number | null;
    },
  ): boolean;
  rpcGroupEvents(events: RpcTraceEvent[]): Array<{ traceId: string; events: RpcTraceEvent[] }>;
  rpcTotalDuration(group: { events: RpcTraceEvent[] }): number | null;
  rpcDisplayName(ev: RpcTraceEvent): string;
}

const vm = new Function(
  `${VIEW_MODEL_JS}
   return { rpcFormatTime, rpcStatusOf, rpcIsStreamPhase, rpcMatchesFilter,
            rpcGroupEvents, rpcTotalDuration, rpcDisplayName };`,
)() as ViewModelApi;

function ev(overrides: Partial<RpcTraceEvent> = {}): RpcTraceEvent {
  return {
    traceId: 't1',
    side: 'renderer',
    phase: 'request',
    service: 'chat',
    method: 'send',
    timestamp: 1000,
    ...overrides,
  };
}

test('rpcStatusOf 覆盖全部阶段', () => {
  assert.equal(vm.rpcStatusOf(ev()), 'pending');
  assert.equal(vm.rpcStatusOf(ev({ phase: 'response', ok: true })), 'ok');
  assert.equal(vm.rpcStatusOf(ev({ phase: 'response', ok: false })), 'error');
  assert.equal(vm.rpcStatusOf(ev({ phase: 'stream-next' })), 'stream');
  assert.equal(
    vm.rpcStatusOf(ev({ phase: 'stream-end', endStatus: 'completed' })),
    'completed',
  );
  assert.equal(vm.rpcStatusOf(ev({ phase: 'stream-end', endStatus: 'aborted' })), 'aborted');
});

test('rpcMatchesFilter：service / method 子串匹配', () => {
  assert.equal(vm.rpcMatchesFilter(ev(), {}), true);
  assert.equal(vm.rpcMatchesFilter(ev(), { service: 'cha' }), true);
  assert.equal(vm.rpcMatchesFilter(ev(), { service: 'cfg' }), false);
  assert.equal(vm.rpcMatchesFilter(ev(), { method: 'sen' }), true);
  assert.equal(vm.rpcMatchesFilter(ev(), { method: 'get' }), false);
});

test('rpcMatchesFilter：状态精确匹配（all 放行）', () => {
  assert.equal(vm.rpcMatchesFilter(ev(), { status: 'all' }), true);
  assert.equal(vm.rpcMatchesFilter(ev(), { status: 'pending' }), true);
  assert.equal(vm.rpcMatchesFilter(ev(), { status: 'ok' }), false);
});

test('rpcMatchesFilter：最小耗时只对带 duration 的事件生效', () => {
  const response = ev({ phase: 'response', ok: true, duration: 12.5 });
  assert.equal(vm.rpcMatchesFilter(response, { minDuration: 10 }), true);
  assert.equal(vm.rpcMatchesFilter(response, { minDuration: 20 }), false);
  assert.equal(vm.rpcMatchesFilter(ev(), { minDuration: 1 }), false);
});

test('rpcMatchesFilter：来源窗口过滤', () => {
  assert.equal(vm.rpcMatchesFilter(ev({ webContentsId: 7 }), { windowId: 7 }), true);
  assert.equal(vm.rpcMatchesFilter(ev({ webContentsId: 7 }), { windowId: 8 }), false);
  assert.equal(vm.rpcMatchesFilter(ev(), { windowId: null }), true);
});

test('rpcGroupEvents 按 timestamp 排序并按 traceId 分组', () => {
  const groups = vm.rpcGroupEvents([
    ev({ traceId: 't2', timestamp: 3000 }),
    ev({ traceId: 't1', timestamp: 1000 }),
    ev({ traceId: 't1', timestamp: 2000, phase: 'response', ok: true }),
  ]);

  assert.equal(groups.length, 2);
  // 分组按组内首个事件的 timestamp 先后排列
  assert.equal(groups[0]!.traceId, 't1');
  assert.deepEqual(
    groups[0]!.events.map((e) => e.timestamp),
    [1000, 2000],
  );
  assert.equal(groups[1]!.traceId, 't2');
});

test('rpcTotalDuration = end 帧时间 − 组内首个事件时间', () => {
  const group = {
    events: [
      ev({ timestamp: 1000 }),
      ev({ timestamp: 1100, phase: 'stream-next' }),
      ev({ timestamp: 1300, phase: 'stream-end', endStatus: 'completed' }),
    ],
  };
  assert.equal(vm.rpcTotalDuration(group), 300);
  assert.equal(vm.rpcTotalDuration({ events: [ev()] }), null);
});

test('取消调用显式标注（F20）', () => {
  const cancel = ev({ service: '__stream', method: 'cancel' });
  assert.equal(vm.rpcDisplayName(cancel), '\u26d4 __stream.cancel（取消调用）');
  assert.equal(vm.rpcDisplayName(ev()), 'chat.send');
});

test('rpcFormatTime 输出 HH:mm:ss.mmm', () => {
  const ts = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
  assert.equal(vm.rpcFormatTime(ts), '03:04:05.006');
});
