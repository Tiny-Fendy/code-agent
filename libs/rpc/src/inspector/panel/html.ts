/**
 * 面板页面（内存 HTML 字符串，零外部资源、零 UI 框架；F15 / D7）
 *
 * 经 `protocol.handle('rpc-inspector')` 直接服务，不走 fs 资产管道（D13）。
 * 视图纯逻辑来自 view-model.ts 的 `VIEW_MODEL_JS`（单源，可单测；D17）。
 */

import { VIEW_MODEL_JS } from './view-model.js';

const PANEL_CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  font: 12px/1.5 -apple-system, "SF Mono", Menlo, Consolas, monospace;
  background: #0f1115; color: #d7dae0; display: flex; flex-direction: column;
}
.bar {
  display: flex; gap: 8px; align-items: center; padding: 8px 10px;
  background: #161a22; border-bottom: 1px solid #232936; flex-wrap: wrap;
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
  color: #8b96a8; background: #131722; border-bottom: 1px solid #232936;
  padding: 6px 8px; white-space: nowrap;
}
tbody tr { border-bottom: 1px solid #1a1f2a; }
tbody tr:hover { background: #171d28; }
td { padding: 4px 8px; vertical-align: top; }
td.t { color: #7b869a; white-space: nowrap; }
td.dir { color: #7b869a; text-align: center; }
td.dur { color: #9aa6ba; white-space: nowrap; text-align: right; }
.side { display: inline-block; width: 16px; text-align: center; border-radius: 3px; font-weight: 700; }
.side.renderer { color: #4d9bff; }
.side.main { color: #35c98a; }
.status { display: inline-block; padding: 0 6px; border-radius: 8px; background: #222a38; color: #9aa6ba; }
.status.ok, .status.completed { background: #123526; color: #4fd39a; }
.status.error, .status.failed { background: #3a1620; color: #ff6b8b; }
.status.aborted { background: #3a2a12; color: #ffb454; }
.status.stream, .status.pending { background: #1a2740; color: #6ea8ff; }
.sub td.name { padding-left: 26px; color: #b7c2d4; }
td.name .indent { display: inline-block; width: 12px; color: #4a566a; }
tr.sub td.t, tr.sub td.dir { color: #576275; }
tr.end td.name { color: #e6ebf5; }
code.fold {
  display: inline-block; max-width: 340px; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; vertical-align: top; cursor: pointer; color: #9fd0ff;
  background: #131a26; padding: 0 4px; border-radius: 3px;
}
code.fold.open { white-space: pre-wrap; word-break: break-all; max-width: 720px; }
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

  function renderOneRow(ev, totalDuration) {
    var isStream = rpcIsStreamPhase(ev);
    var status = rpcStatusOf(ev);
    var duration = '';
    if (typeof ev.duration === 'number') duration = ev.duration.toFixed(1) + ' ms';
    else if (ev.phase === 'stream-end' && totalDuration !== null) duration = totalDuration + ' ms';
    var payload = ev.payload === undefined || ev.payload === null ? '' : String(ev.payload);
    var cls = (isStream ? 'sub' : '') +
      (status === 'error' || status === 'failed' ? ' bad' : '') +
      (ev.phase === 'stream-end' ? ' end' : '');
    return '<tr class="' + cls.trim() + '">' +
      '<td class="t">' + rpcFormatTime(ev.timestamp) + '</td>' +
      '<td><span class="side ' + ev.side + '">' + (ev.side === 'renderer' ? 'R' : 'M') + '</span></td>' +
      '<td class="dir">' + (ev.phase === 'request' ? '\\u2192' : '\\u2190') + '</td>' +
      '<td class="name">' + (isStream ? '<span class="indent">\\u2514</span>' : '') +
        esc(rpcDisplayName(ev)) + '</td>' +
      '<td><span class="status ' + status + '">' + esc(status) + '</span></td>' +
      '<td class="dur">' + duration + '</td>' +
      '<td class="payload">' + (payload ? '<code class="fold">' + esc(payload) + '</code>' : '') + '</td>' +
      '</tr>';
  }

  function renderGroup(traceId) {
    var group = state.groups.get(traceId);
    var existing = state.tbodies.get(traceId);
    var visible = group ? group.events.filter(function (ev) {
      return rpcMatchesFilter(ev, state.filters);
    }) : [];

    if (!visible.length) {
      if (existing) { existing.remove(); state.tbodies.delete(traceId); }
      return;
    }

    var totalDuration = rpcTotalDuration(group);
    var rows = '';
    for (var i = 0; i < visible.length; i++) rows += renderOneRow(visible[i], totalDuration);

    var tbody = document.createElement('tbody');
    tbody.setAttribute('data-trace-id', traceId);
    tbody.innerHTML = rows;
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
      html += '<option value="' + id + '">窗口 ' + id + '</option>';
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
    if (target && target.classList && target.classList.contains('fold')) {
      target.classList.toggle('open');
    }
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
        <th>时间</th><th>侧</th><th>方向</th><th>service.method</th>
        <th>状态</th><th>耗时</th><th>payload</th>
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
