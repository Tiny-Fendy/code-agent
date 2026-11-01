/**
 * 面板视图纯逻辑单测（Task 6 / D17）
 *
 * 逻辑以 JS 源码形式提供（面板内联与测试同源），此处用 Function 求值后断言。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VIEW_MODEL_JS } from '../../src/inspector/panel/page/view-model';
import { RENDER_JS } from '../../src/inspector/panel/page/render';
import { PANEL_HTML } from '../../src/inspector/panel/page/html';
import { sanitizeTraceEvent } from '../../src/inspector/core/sanitize';
import type { RpcTraceEvent } from '../../src/inspector/core/types';

interface ViewModelApi {
  rpcFormatTime(ts: number): string;
  rpcStatusOf(ev: RpcTraceEvent): string;
  rpcStatusClass(status: string): string;
  rpcIsStreamPhase(ev: RpcTraceEvent): boolean;
  rpcEventOf(
    group: { events: RpcTraceEvent[] },
    phase: RpcTraceEvent['phase'],
  ): RpcTraceEvent | null;
  rpcFramesOf(group: { events: RpcTraceEvent[] }): RpcTraceEvent[];
  rpcStartedAt(group: { events: RpcTraceEvent[] }): number | null;
  rpcCallStatus(group: { events: RpcTraceEvent[] }): string;
  rpcCallDuration(group: { events: RpcTraceEvent[] }): number | null;
  rpcMatchesCall(
    group: { events: RpcTraceEvent[] },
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
  rpcTransferOf(ev: RpcTraceEvent): string;
  rpcFormatPayload(value: unknown): string;
  rpcHasPayload(value: unknown): boolean;
  rpcFmtDuration(ms: unknown): string;
  rpcEscapeHtml(value: unknown): string;
  rpcRenderCallRow(
    traceId: string,
    group: { events: RpcTraceEvent[] },
    open: boolean,
    openPayload: Set<string>,
  ): string;
  rpcRenderDetailRow(
    traceId: string,
    label: string,
    ev: RpcTraceEvent,
    openPayload: Set<string>,
  ): string;
  rpcRenderPayloadRow(
    traceId: string,
    ev: RpcTraceEvent,
    colspan: number,
    openPayload: Set<string>,
  ): string;
  rpcRenderWindowOptionsHtml(windows: Array<number | string>): string;
}

const vm = new Function(
  `${VIEW_MODEL_JS}
   ${RENDER_JS}
   return { rpcFormatTime, rpcStatusOf, rpcStatusClass, rpcIsStreamPhase, rpcEventOf, rpcFramesOf,
            rpcStartedAt, rpcCallStatus, rpcCallDuration, rpcMatchesCall,
            rpcGroupEvents, rpcTotalDuration, rpcDisplayName, rpcTransferOf,
            rpcFmtDuration, rpcFormatPayload, rpcHasPayload, rpcEscapeHtml, rpcRenderCallRow,
            rpcRenderDetailRow, rpcRenderPayloadRow, rpcRenderWindowOptionsHtml };`,
)() as ViewModelApi;

/** 测试用事件工厂：面板视图逻辑是 JS 源码，此处只求形状可断言，不校验联合分支 */
function ev(overrides: Record<string, unknown> = {}): RpcTraceEvent {
  return {
    traceId: 't1',
    side: 'renderer',
    phase: 'request',
    service: 'chat',
    method: 'send',
    timestamp: 1000,
    payload: [],
    ...overrides,
  } as RpcTraceEvent;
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

test('rpcStatusClass：已知状态原样返回，未知值回落 pending（防 class 属性注入）', () => {
  for (const s of ['ok', 'error', 'completed', 'failed', 'aborted', 'stream', 'pending']) {
    assert.equal(vm.rpcStatusClass(s), s);
  }
  assert.equal(vm.rpcStatusClass('x" onmouseover="alert(1)'), 'pending');
  assert.equal(vm.rpcStatusClass(''), 'pending');
  assert.equal(vm.rpcStatusClass('end'), 'pending');
});

const unary = {
  events: [
    ev({ timestamp: 1000 }),
    ev({ phase: 'response', ok: true, duration: 12.5, timestamp: 1100 }),
  ],
};

test('rpcMatchesCall：service / method 子串匹配', () => {
  assert.equal(vm.rpcMatchesCall(unary, {}), true);
  assert.equal(vm.rpcMatchesCall(unary, { service: 'cha' }), true);
  assert.equal(vm.rpcMatchesCall(unary, { service: 'cfg' }), false);
  assert.equal(vm.rpcMatchesCall(unary, { method: 'sen' }), true);
  assert.equal(vm.rpcMatchesCall(unary, { method: 'get' }), false);
});

test('rpcMatchesCall：按调用级状态匹配（all 放行）', () => {
  assert.equal(vm.rpcMatchesCall(unary, { status: 'all' }), true);
  assert.equal(vm.rpcMatchesCall(unary, { status: 'ok' }), true);
  assert.equal(vm.rpcMatchesCall(unary, { status: 'error' }), false);
  assert.equal(vm.rpcMatchesCall({ events: [ev()] }, { status: 'pending' }), true);
});

test('rpcMatchesCall：最小耗时按调用级耗时判断', () => {
  assert.equal(vm.rpcMatchesCall(unary, { minDuration: 10 }), true);
  assert.equal(vm.rpcMatchesCall(unary, { minDuration: 20 }), false);
  assert.equal(vm.rpcMatchesCall({ events: [ev()] }, { minDuration: 1 }), false);
});

test('rpcMatchesCall：来源窗口只要组内有该窗口事件即命中', () => {
  const group = { events: [ev(), ev({ side: 'main', phase: 'request', webContentsId: 7 })] };
  assert.equal(vm.rpcMatchesCall(group, { windowId: 7 }), true);
  assert.equal(vm.rpcMatchesCall(group, { windowId: 8 }), false);
  assert.equal(vm.rpcMatchesCall(group, { windowId: null }), true);
});

test('rpcEventOf：同阶段优先 renderer 侧，缺失退回 main 侧', () => {
  const group = {
    events: [
      ev({ side: 'main', phase: 'request', timestamp: 1001 }),
      ev({ side: 'renderer', phase: 'request', timestamp: 1000 }),
    ],
  };
  assert.equal(vm.rpcEventOf(group, 'request')!.side, 'renderer');
  assert.equal(vm.rpcEventOf({ events: [ev({ side: 'main' })] }, 'request')!.side, 'main');
  assert.equal(vm.rpcEventOf({ events: [ev()] }, 'response'), null);
});

test('rpcFramesOf：帧去重（两侧都记录时只取 renderer 侧）', () => {
  const group = {
    events: [
      ev({ timestamp: 1000 }),
      ev({ side: 'main', phase: 'stream-next', timestamp: 1100 }),
      ev({ side: 'renderer', phase: 'stream-next', timestamp: 1101 }),
      ev({ side: 'renderer', phase: 'stream-end', endStatus: 'completed', timestamp: 1300 }),
    ],
  };
  const frames = vm.rpcFramesOf(group);
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.side, 'renderer');
});

test('rpcCallStatus / rpcCallDuration：Unary 取响应侧，流取 end 帧与总耗时', () => {
  assert.equal(vm.rpcCallStatus(unary), 'ok');
  assert.equal(vm.rpcCallDuration(unary), 12.5);

  assert.equal(vm.rpcCallStatus({ events: [ev()] }), 'pending');
  assert.equal(vm.rpcCallDuration({ events: [ev()] }), null);

  const stream = {
    events: [
      ev({ timestamp: 1000 }),
      ev({ phase: 'stream-next', timestamp: 1100 }),
      ev({ phase: 'stream-end', endStatus: 'completed', timestamp: 1300 }),
    ],
  };
  assert.equal(vm.rpcCallStatus(stream), 'completed');
  assert.equal(vm.rpcCallDuration(stream), 300);

  assert.equal(
    vm.rpcCallStatus({ events: [ev({ timestamp: 1000 }), ev({ phase: 'stream-next', timestamp: 1100 })] }),
    'stream',
  );
});

test('rpcStartedAt：取组内最早事件时间戳', () => {
  const group = { events: [ev({ timestamp: 1200 }), ev({ phase: 'response', timestamp: 1000 })] };
  assert.equal(vm.rpcStartedAt(group), 1000);
  assert.equal(vm.rpcStartedAt({ events: [] }), null);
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

test('rpcTransferOf：request 为 Renderer → Main，其余为 Main → Renderer', () => {
  assert.equal(vm.rpcTransferOf(ev({ phase: 'request' })), 'Renderer \u2192 Main');
  assert.equal(vm.rpcTransferOf(ev({ phase: 'request', side: 'main' })), 'Renderer \u2192 Main');
  assert.equal(vm.rpcTransferOf(ev({ phase: 'response', side: 'main' })), 'Main \u2192 Renderer');
  assert.equal(vm.rpcTransferOf(ev({ phase: 'stream-next', side: 'main' })), 'Main \u2192 Renderer');
  assert.equal(vm.rpcTransferOf(ev({ phase: 'stream-end', side: 'renderer' })), 'Main \u2192 Renderer');
});

test('rpcFormatPayload：对象按 2 空格缩进 JSON，简单类型原文', () => {
  assert.equal(vm.rpcFormatPayload({ a: 1, b: ['x'] }), '{\n  "a": 1,\n  "b": [\n    "x"\n  ]\n}');
  assert.equal(vm.rpcFormatPayload('hi'), 'hi');
  assert.equal(vm.rpcFormatPayload(42), '42');
  assert.equal(vm.rpcFormatPayload(true), 'true');
  assert.equal(vm.rpcFormatPayload(null), 'null');
  assert.equal(vm.rpcFormatPayload(undefined), '');
});

test('rpcHasPayload：undefined / null / 空串不展示', () => {
  assert.equal(vm.rpcHasPayload(undefined), false);
  assert.equal(vm.rpcHasPayload(null), false);
  assert.equal(vm.rpcHasPayload(''), false);
  assert.equal(vm.rpcHasPayload({ a: 1 }), true);
  assert.equal(vm.rpcHasPayload(0), true);
});

test('rpcEscapeHtml：转义 & < > "', () => {
  assert.equal(
    vm.rpcEscapeHtml('<img src="x" onerror="alert(1)">'),
    '&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;',
  );
  assert.equal(vm.rpcEscapeHtml('a & b'), 'a &amp; b');
  assert.equal(vm.rpcEscapeHtml(42), '42');
});

test('调用行：伪造 endStatus 不跳出 class 属性，文本按纯文本渲染', () => {
  const evil = 'x" onmouseover="alert(1)';
  const group = { events: [ev({ phase: 'stream-end', endStatus: evil, timestamp: 1000 })] };
  const html = vm.rpcRenderCallRow('t1', group, false, new Set());

  assert.equal(html.includes('class="status x"'), false);
  assert.match(html, /class="status pending"/);
  assert.equal(html.includes('onmouseover="alert(1)">'), false);
  assert.match(html, /&quot; onmouseover=&quot;alert\(1\)/);
});

test('详情行：伪造 endStatus 同样收敛为白名单类名', () => {
  const evil = 'x" onmouseover="alert(1)';
  const html = vm.rpcRenderDetailRow(
    't1',
    '帧',
    ev({ phase: 'stream-end', endStatus: evil, timestamp: 1000 }),
    new Set(),
  );

  assert.match(html, /class="status pending"/);
  assert.equal(html.includes('onmouseover="alert(1)">'), false);
});

test('调用名含标签时按纯文本渲染（service / method 不进入标签结构）', () => {
  const group = {
    events: [ev({ service: '<img src=x onerror=alert(1)>', method: 'send' })],
  };
  const html = vm.rpcRenderCallRow('t1', group, false, new Set());

  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('onerror=alert(1)>'), false);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;\.send/);
});

test('payload 行：默认收起，展开后脚本按纯文本转义', () => {
  const event = ev({ payload: '</pre><script>alert(1)</script>' });
  const key = 't1|1000|request|renderer';

  const collapsed = vm.rpcRenderPayloadRow('t1', event, 5, new Set());
  assert.equal(collapsed.includes('<pre class="pfull">'), false);
  assert.match(collapsed, /data-open="false"/);

  const opened = vm.rpcRenderPayloadRow('t1', event, 5, new Set([key]));
  assert.equal(opened.includes('<script'), false);
  assert.match(opened, /data-open="true"/);
  assert.match(opened, /&lt;\/pre&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('payload 切换 key 自身来自 traceId，进入属性前已转义', () => {
  const html = vm.rpcRenderPayloadRow(
    't"1',
    ev({ payload: 'x' }),
    5,
    new Set(),
  );

  assert.equal(html.includes('data-key="t"1'), false);
  assert.match(html, /data-key="t&quot;1\|/);
});

test('render 展开态为显式参数：收起 / 行展开 / payload 展开三种输出', () => {
  const group = {
    events: [
      ev({ timestamp: 1000, payload: { q: 'x' } }),
      ev({ phase: 'response', ok: true, timestamp: 1100, duration: 12.5, payload: { a: 1 } }),
    ],
  };

  const collapsed = vm.rpcRenderCallRow('t1', group, false, new Set());
  assert.match(collapsed, /<tr class="detail-row hidden">/);
  assert.equal(collapsed.includes('data-open="true"'), false);
  assert.equal(collapsed.includes('<pre class="pfull">'), false);

  const expanded = vm.rpcRenderCallRow('t1', group, true, new Set());
  assert.match(expanded, /<tr class="detail-row">/);
  assert.equal(expanded.includes('detail-row hidden'), false);
  assert.match(expanded, /<td class="phase">请求<\/td>/);
  assert.match(expanded, /<td class="phase">响应<\/td>/);

  const payloadOpen = vm.rpcRenderCallRow('t1', group, true, new Set(['t1|1000|request|renderer']));
  assert.match(payloadOpen, /data-open="true"/);
  assert.match(payloadOpen, /<pre class="pfull">/);
});

test('窗口选项：上报 id 进入 value / 文本前已转义', () => {
  const html = vm.rpcRenderWindowOptionsHtml([7]);
  assert.match(html, /<option value="7">窗口 7<\/option>/);

  const forged = vm.rpcRenderWindowOptionsHtml(['7" onfocus="alert(1)']);
  assert.equal(forged.includes('onfocus="alert(1)">'), false);
  assert.match(forged, /&quot;/);
});

test('面板内联脚本可解析（HTML 构建抽取后无语法错误）', () => {
  const script = PANEL_HTML.match(/<script>\n([\s\S]*?)\n<\/script>/);
  assert.ok(script && script[1]);
  assert.doesNotThrow(() => new Function(script[1]));
});

test('端到端：伪造上报被入口校验拦截，合法上报渲染后无标签注入', () => {
  const forged = {
    traceId: 't1',
    side: 'renderer',
    phase: 'stream-end',
    service: 'chat',
    method: 'send',
    timestamp: 1000,
    streamId: 's1',
    endStatus: 'x" onmouseover="alert(1)',
  };
  assert.equal(sanitizeTraceEvent(forged), null);

  const legit = sanitizeTraceEvent({
    traceId: 't1',
    side: 'renderer',
    phase: 'request',
    service: 'chat',
    method: 'send',
    timestamp: 1000,
    payload: ['<img src=x onerror=alert(1)>'],
  });
  assert.ok(legit);

  const html = vm.rpcRenderCallRow(
    't1',
    { events: [legit] },
    false,
    new Set(['t1|1000|request|renderer']),
  );
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});
