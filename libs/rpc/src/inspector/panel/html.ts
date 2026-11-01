/**
 * 面板页面（内存 HTML 字符串，零外部资源、零 UI 框架；F15 / D7）
 *
 * 经 `protocol.handle('rpc-inspector')` 直接服务，不走 fs 资产管道（D13）。
 * 视图纯逻辑来自 view-model.ts 的 `VIEW_MODEL_JS`（单源，可单测；D17）。
 *
 * 表格结构：一行 = 一次完整往返（类比 DevTools Network 的一条请求）；
 * 展开后为嵌套表格，依次列出「请求 / 响应 / 流帧」，payload 再各自折叠（对象按 JSON 缩进）。
 */

import { VIEW_MODEL_JS } from './view-model.js';

const PANEL_CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  font: 12px/1.5 -apple-system, "SF Mono", Menlo, Consolas, monospace;
  background: #0a0e14; color: #d7dae0; display: flex; flex-direction: column;
}
.bar {
  display: flex; gap: 8px; align-items: center; padding: 8px 10px;
  background: #11161f; border-bottom: 1px solid #232936; flex-wrap: wrap;
}
.bar input, .bar select, .bar button {
  background: #0f1115; color: #d7dae0; border: 1px solid #2c3444;
  border-radius: 4px; padding: 4px 8px; font: inherit; outline: none;
}
.bar input::placeholder { color: #5c6676; }
.bar input:focus, .bar select:focus { border-color: #3d7eff; }
.bar button { cursor: pointer; }
.bar button:hover { border-color: #3d7eff; }
.bar button.active { background: #3d7eff; border-color: #3d7eff; color: #fff; }
.stat { margin-left: auto; color: #7b869a; }
main { flex: 1; overflow: auto; padding: 0 0 24px; }
table { width: 100%; border-collapse: collapse; }
thead th {
  position: sticky; top: 0; z-index: 1; text-align: left; font-weight: 600;
  color: #8b96a8; background: #0e131b; border-bottom: 1px solid #1e2533;
  padding: 6px 8px; white-space: nowrap;
}
tbody tr { border-bottom: 1px solid #1a1f2a; }
td { padding: 4px 8px; vertical-align: top; }
td.t { color: #7b869a; white-space: nowrap; }
td.dur { color: #9aa6ba; white-space: nowrap; }
td.name { color: #e6ebf5; }
td.flow { white-space: nowrap; }
.party.renderer { color: #4d9bff; font-weight: 600; }
.party.main { color: #35c98a; font-weight: 600; }
.arrow { color: #5c6676; padding: 0 4px; }
.tag {
  font-size: 10px; padding: 0 4px; border-radius: 3px; margin-left: 6px;
  background: #1a2740; color: #6ea8ff; font-weight: 400;
}
.chev { width: 18px; color: #6b7789; text-align: center; cursor: pointer; }

/* 一次调用一行 + 展开的嵌套表格 */
tbody tr.call-row { background: #1b2433; cursor: pointer; }
tbody tr.call-row:hover { background: #232f42; }
/* 展开区域：偏蓝的深色面板 + 左侧引导边，与外层调用行拉开层次 */
tr.detail-row > td {
  padding: 8px 12px 10px 20px;
  background: #212d41;
  border-top: 1px solid #2f3f59;
  border-bottom: 1px solid #2f3f59;
  border-left: 2px solid #3a5684;
  box-shadow: inset 0 1px 0 rgba(150, 190, 255, .07);
}
table.events { border-collapse: collapse; }
table.events thead th {
  position: static; background: #1a2434; font-weight: 500; font-size: 11px;
  color: #8b99b0; padding: 3px 8px; border-bottom: 1px solid #31415a;
}
table.events td.phase { color: #9dabc2; white-space: nowrap; }
table.events td { padding: 2px 8px; }
table.events tr.ev { border-bottom: none; }
table.events tr.ev:hover { background: #29374f; }

/* payload：手风琴。标题是胶囊按钮，内容是深色卡片，二者视觉分层 */
tr.prow { border-bottom: none; }
tr.prow > td { padding: 1px 8px 4px; }
.ptoggle {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 1px 8px; border-radius: 999px;
  border: 1px solid #3a4e6c; background: #2a3950;
  color: #9fb2cc; font-size: 11px; line-height: 15px;
  letter-spacing: 0.2px; cursor: pointer; user-select: none;
  transition: color .12s, border-color .12s, background .12s;
}
.ptoggle:hover { color: #b6d0f2; border-color: #4a668c; background: #31425c; }
.ptoggle[data-open="true"] {
  color: #c8e0ff; border-color: #4f7fc0; background: #2d5285;
  box-shadow: 0 0 0 1px rgba(120, 170, 255, .18);
}
pre.pfull {
  margin: 6px 0 2px; padding: 9px 12px; max-height: 260px; overflow: auto;
  white-space: pre-wrap; word-break: break-all;
  background: #16202e; border: 1px solid #31445e;
  border-left: 3px solid #5b96e8; border-radius: 5px;
  color: #cfd9e6; font-size: 11.5px; line-height: 1.55;
  box-shadow: 0 1px 2px rgba(0, 0, 0, .35);
}

.status { display: inline-block; padding: 0 6px; border-radius: 8px; background: #222a38; color: #9aa6ba; }
.status.ok, .status.completed { background: #123526; color: #4fd39a; }
.status.error, .status.failed { background: #3a1620; color: #ff6b8b; }
.status.aborted { background: #3a2a12; color: #ffb454; }
.status.stream, .status.pending { background: #1a2740; color: #6ea8ff; }
.empty { padding: 48px 16px; text-align: center; color: #5c6676; }
.hidden { display: none; }
`;

/** 面板页面应用逻辑（内联，无模板字符串以避开外层插值） */
const PANEL_APP_JS = `
(function () {
  var api = window.__rpcInspector;
  var table = document.getElementById('events-table');
  var empty = document.getElementById('empty');
  var stat = document.getElementById('stat');
  var fService = document.getElementById('f-service');
  var fMethod = document.getElementById('f-method');
  var fStatus = document.getElementById('f-status');
  var fMin = document.getElementById('f-min');
  var fWindow = document.getElementById('f-window');
  var btnPause = document.getElementById('btn-pause');
  var btnClear = document.getElementById('btn-clear');

  var state = {
    groups: new Map(), tbodies: new Map(), dirty: new Set(),
    expanded: new Set(), openPayload: new Set(),
    filters: { service: '', method: '', status: 'all', minDuration: 0, windowId: null },
    windows: new Set(), totalEvents: 0, paused: false, scheduled: false
  };

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function readFilters() {
    state.filters = {
      service: fService.value.trim(),
      method: fMethod.value.trim(),
      status: fStatus.value || 'all',
      minDuration: Number(fMin.value) || 0,
      windowId: fWindow.value === '' ? null : Number(fWindow.value)
    };
  }

  function fmtDuration(ms) {
    return typeof ms === 'number' ? ms.toFixed(1) + ' ms' : '';
  }

  function evKey(traceId, ev) {
    return traceId + '|' + ev.timestamp + '|' + ev.phase + '|' + ev.side;
  }

  function party(name) {
    return '<span class="party ' + name.toLowerCase() + '">' + name + '</span>';
  }

  function flowHtml(from, to, arrow) {
    return party(from) + '<span class="arrow">' + arrow + '</span>' + party(to);
  }

  /** 发送方 → 接收方单元格（进程全名 + 配色） */
  function transferHtml(ev) {
    var parts = rpcTransferOf(ev).split(' \\u2192 ');
    return flowHtml(parts[0], parts[1], '\\u2192');
  }

  /** payload 独立一行：手风琴，默认收起（只显示切换标签），点击展开完整 JSON / 原文 */
  function renderPayloadRow(traceId, ev, colspan) {
    if (!rpcHasPayload(ev.payload)) return '';
    var key = evKey(traceId, ev);
    var open = state.openPayload.has(key);
    var body = open
      ? '<pre class="pfull">' + esc(rpcFormatPayload(ev.payload)) + '</pre>'
      : '';
    return '<tr class="prow"><td colspan="' + colspan + '">' +
      '<span class="ptoggle" data-key="' + esc(key) + '" data-open="' +
      (open ? 'true' : 'false') + '">' +
      (open ? '\\u25be' : '\\u25b8') + ' payload</span>' + body +
      '</td></tr>';
  }

  /** 详情行（嵌套表格里）：请求 / 响应 / 帧，各带 payload 手风琴 */
  function renderDetailRow(traceId, label, ev) {
    var st = rpcStatusOf(ev);
    var status = ev.phase === 'request' ? '' :
      '<span class="status ' + rpcStatusClass(st) + '">' + esc(st) + '</span>';
    return '<tr class="ev">' +
      '<td class="t">' + rpcFormatTime(ev.timestamp) + '</td>' +
      '<td class="phase">' + label + '</td>' +
      '<td class="flow">' + transferHtml(ev) + '</td>' +
      '<td>' + status + '</td>' +
      '<td class="dur">' + fmtDuration(ev.duration) + '</td>' +
      '</tr>' + renderPayloadRow(traceId, ev, 5);
  }

  /** 调用详情：一次往返的请求与响应，流式再追加帧；默认收起 */
  function renderCallDetail(traceId, group, open) {
    var rows = '';
    var req = rpcEventOf(group, 'request');
    if (req) rows += renderDetailRow(traceId, '请求', req);
    var resp = rpcEventOf(group, 'response');
    if (resp) rows += renderDetailRow(traceId, '响应', resp);
    var frames = rpcFramesOf(group);
    for (var i = 0; i < frames.length; i++) {
      rows += renderDetailRow(traceId, '帧', frames[i]);
    }
    return '<tr class="detail-row' + (open ? '' : ' hidden') + '"><td colspan="6">' +
      '<table class="events"><thead><tr>' +
      '<th>时间</th><th>阶段</th><th>发送方 → 接收方</th><th>状态</th><th>耗时</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table>' +
      '</td></tr>';
  }

  /** 主表一行 = 一次完整往返（请求 + 响应 + 流帧都收进详情） */
  function renderCallRow(traceId, group) {
    var open = state.expanded.has(traceId);
    var frames = rpcFramesOf(group);
    var status = rpcCallStatus(group);
    return '<tr class="call-row">' +
      '<td class="name">' + esc(rpcDisplayName(group.events[0])) +
        (frames.length ? '<span class="tag">流式帧 ' + frames.length + '</span>' : '') + '</td>' +
      '<td class="t">' + rpcFormatTime(rpcStartedAt(group)) + '</td>' +
      '<td class="flow">' + flowHtml('Renderer', 'Main', '\\u21c4') + '</td>' +
      '<td><span class="status ' + rpcStatusClass(status) + '">' + esc(status) + '</span></td>' +
      '<td class="dur">' + fmtDuration(rpcCallDuration(group)) + '</td>' +
      '<td class="chev">' + (open ? '\\u25be' : '\\u25b8') + '</td>' +
      '</tr>' + renderCallDetail(traceId, group, open);
  }

  function renderGroup(traceId) {
    var group = state.groups.get(traceId);
    var existing = state.tbodies.get(traceId);
    if (!group || !rpcMatchesCall(group, state.filters)) {
      if (existing) { existing.remove(); state.tbodies.delete(traceId); }
      return;
    }

    var tbody = document.createElement('tbody');
    tbody.setAttribute('data-trace-id', traceId);
    tbody.innerHTML = renderCallRow(traceId, group);
    if (existing) existing.replaceWith(tbody); else table.appendChild(tbody);
    state.tbodies.set(traceId, tbody);
  }

  function rebuild() {
    table.querySelectorAll('tbody').forEach(function (t) { t.remove(); });
    state.tbodies.clear();
    var groups = Array.from(state.groups.values()).sort(function (a, b) {
      return a.events[0].timestamp - b.events[0].timestamp;
    });
    for (var i = 0; i < groups.length; i++) renderGroup(groups[i].traceId);
    updateStat();
  }

  function updateStat() {
    var calls = state.groups.size;
    stat.textContent = state.totalEvents + ' 条事件 / ' + calls + ' 次调用' +
      (state.paused ? '（已暂停）' : '');
    empty.classList.toggle('hidden', state.totalEvents > 0);
  }

  function renderWindowOptions() {
    var current = fWindow.value;
    var html = '<option value="">全部窗口</option>';
    Array.from(state.windows).sort(function (a, b) { return a - b; }).forEach(function (id) {
      html += '<option value="' + esc(id) + '">窗口 ' + esc(id) + '</option>';
    });
    fWindow.innerHTML = html;
    fWindow.value = state.windows.has(Number(current)) ? current : '';
  }

  function ingest(batch) {
    for (var i = 0; i < batch.length; i++) {
      var ev = batch[i];
      if (!ev || typeof ev.traceId !== 'string') continue;
      var group = state.groups.get(ev.traceId);
      if (!group) {
        group = { traceId: ev.traceId, events: [] };
        state.groups.set(ev.traceId, group);
      }
      group.events.push(ev);
      state.totalEvents++;
      state.dirty.add(ev.traceId);
      if (ev.webContentsId !== undefined && ev.webContentsId !== null &&
          !state.windows.has(ev.webContentsId)) {
        state.windows.add(ev.webContentsId);
        renderWindowOptions();
      }
    }
    schedule();
  }

  function schedule() {
    if (state.scheduled) return;
    state.scheduled = true;
    requestAnimationFrame(function () {
      state.scheduled = false;
      if (state.paused) return;
      var dirty = Array.from(state.dirty);
      state.dirty.clear();
      for (var i = 0; i < dirty.length; i++) renderGroup(dirty[i]);
      updateStat();
    });
  }

  function resetState() {
    state.groups.clear();
    state.tbodies.clear();
    state.dirty.clear();
    state.windows.clear();
    state.expanded.clear();
    state.openPayload.clear();
    state.totalEvents = 0;
    table.querySelectorAll('tbody').forEach(function (t) { t.remove(); });
    renderWindowOptions();
    updateStat();
  }

  function setPaused(next) {
    state.paused = next;
    btnPause.textContent = next ? '恢复' : '暂停';
    btnPause.classList.toggle('active', next);
    if (!next) {
      // 恢复：丢弃本地视图，重新 subscribe 拉全量快照重建（D5.3）
      resetState();
      api.subscribe();
    } else {
      updateStat();
    }
  }

  api.onEvent(function (payload) {
    if (!payload) return;
    if (payload.type === 'snapshot') {
      resetState();
      ingest(payload.events || []);
    } else if (payload.type === 'event') {
      if (state.paused) return;
      ingest([payload.event]);
    } else if (payload.type === 'cleared') {
      resetState();
    }
  });

  function applyFilter() {
    readFilters();
    rebuild();
  }

  fService.addEventListener('input', applyFilter);
  fMethod.addEventListener('input', applyFilter);
  fStatus.addEventListener('change', applyFilter);
  fMin.addEventListener('input', applyFilter);
  fWindow.addEventListener('change', applyFilter);

  table.addEventListener('click', function (e) {
    var target = e.target;
    if (!target || !target.closest) return;

    var toggle = target.closest('.ptoggle');
    if (toggle) {
      var key = toggle.getAttribute('data-key');
      if (state.openPayload.has(key)) state.openPayload.delete(key);
      else state.openPayload.add(key);
      // payload 行可能在嵌套表格里，向上找带 traceId 的外层 tbody
      var host = toggle.closest('tbody[data-trace-id]');
      if (host) renderGroup(host.getAttribute('data-trace-id'));
      return;
    }

    var row = target.closest('tr.call-row');
    if (!row) return;
    var tbody = row.closest('tbody[data-trace-id]');
    if (!tbody) return;
    var traceId = tbody.getAttribute('data-trace-id');
    if (state.expanded.has(traceId)) state.expanded.delete(traceId);
    else state.expanded.add(traceId);
    renderGroup(traceId);
  });

  btnPause.addEventListener('click', function () { setPaused(!state.paused); });
  btnClear.addEventListener('click', function () { api.clear(); });

  renderWindowOptions();
  updateStat();
  api.subscribe();
})();
`;

export const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:" />
<title>RPC Inspector</title>
<style>${PANEL_CSS}</style>
</head>
<body>
<header class="bar">
  <input id="f-service" placeholder="service 包含" size="12" />
  <input id="f-method" placeholder="method 包含" size="12" />
  <select id="f-status">
    <option value="all">全部状态</option>
    <option value="pending">请求中</option>
    <option value="ok">ok</option>
    <option value="error">error</option>
    <option value="stream">帧</option>
    <option value="completed">completed</option>
    <option value="failed">failed</option>
    <option value="aborted">aborted</option>
  </select>
  <input id="f-min" type="number" min="0" step="1" placeholder="耗时≥(ms)" size="8" />
  <select id="f-window"><option value="">全部窗口</option></select>
  <button id="btn-pause">暂停</button>
  <button id="btn-clear">清除</button>
  <span id="stat" class="stat"></span>
</header>
<main>
  <table id="events-table">
    <thead>
      <tr>
        <th>调用</th><th>时间</th><th>发送方 → 接收方</th>
        <th>状态</th><th>耗时</th><th></th>
      </tr>
    </thead>
  </table>
  <div id="empty" class="empty">暂无事件——在业务页面调用任意 RPC 方法后，此处出现完整时间线</div>
</main>
<script>
${VIEW_MODEL_JS}
${PANEL_APP_JS}
</script>
</body>
</html>`;
