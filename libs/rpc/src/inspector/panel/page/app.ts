/**
 * 面板控制器（唯一的状态与 DOM 读写方）
 *
 * 状态：groups / tbodies / dirty / expanded / openPayload / filters / windows / paused。
 * 渲染只调 view-model 与 render 段，展开态作为显式参数传给 render（004 3.4）。
 * 作为 `APP_JS` 内联进页面，与前后两段共享同一个 IIFE 作用域。
 */

export const APP_JS = `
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

  function readFilters() {
    state.filters = {
      service: fService.value.trim(),
      method: fMethod.value.trim(),
      status: fStatus.value || 'all',
      minDuration: Number(fMin.value) || 0,
      windowId: fWindow.value === '' ? null : Number(fWindow.value)
    };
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
    tbody.innerHTML = rpcRenderCallRow(
      traceId, group, state.expanded.has(traceId), state.openPayload
    );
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
    fWindow.innerHTML = rpcRenderWindowOptionsHtml(Array.from(state.windows));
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
`;
