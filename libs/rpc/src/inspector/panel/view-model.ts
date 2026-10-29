/**
 * 面板视图纯逻辑（以 JS 源码形式提供，单源复用）
 *
 * 面板页面必须自包含（内存 HTML、零外部资源，F15），无法 import 模块；
 * 故把分组 / 过滤 / 状态判定写成一段可内联的脚本源码：
 * - `PANEL_HTML` 直接内嵌 `VIEW_MODEL_JS` 在页面中执行
 * - 单测用 `new Function(VIEW_MODEL_JS + '; return {...}')()` 求值后断言（D17）
 *
 * 内联代码只用 ES2020 语法，不引外部依赖。
 */

export const VIEW_MODEL_JS = `
function rpcFormatTime(ts) {
  var d = new Date(ts);
  function pad(n, w) { return String(n).padStart(w, '0'); }
  return pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' +
    pad(d.getSeconds(), 2) + '.' + pad(d.getMilliseconds(), 3);
}

function rpcStatusOf(ev) {
  if (ev.phase === 'response') return ev.ok === false ? 'error' : 'ok';
  if (ev.phase === 'stream-end') return ev.endStatus || 'end';
  if (ev.phase === 'stream-next') return 'stream';
  return 'pending';
}

function rpcIsStreamPhase(ev) {
  return ev.phase === 'stream-next' || ev.phase === 'stream-end';
}

function rpcMatchesFilter(ev, filter) {
  if (filter.service && ev.service.indexOf(filter.service) === -1) return false;
  if (filter.method && ev.method.indexOf(filter.method) === -1) return false;
  if (filter.status && filter.status !== 'all' && rpcStatusOf(ev) !== filter.status) return false;
  if (filter.minDuration) {
    if (typeof ev.duration !== 'number' || ev.duration < filter.minDuration) return false;
  }
  if (filter.windowId !== null && filter.windowId !== undefined && ev.webContentsId !== filter.windowId) {
    return false;
  }
  return true;
}

function rpcGroupEvents(events) {
  var sorted = events.slice().sort(function (a, b) { return a.timestamp - b.timestamp; });
  var groups = new Map();
  for (var i = 0; i < sorted.length; i++) {
    var ev = sorted[i];
    var g = groups.get(ev.traceId);
    if (!g) { g = { traceId: ev.traceId, events: [] }; groups.set(ev.traceId, g); }
    g.events.push(ev);
  }
  return Array.from(groups.values());
}

/** 流的总耗时：end 帧 timestamp − 组内首个事件 timestamp（D5.2） */
function rpcTotalDuration(group) {
  var end = null;
  for (var i = 0; i < group.events.length; i++) {
    if (group.events[i].phase === 'stream-end') end = group.events[i];
  }
  if (!end || group.events.length === 0) return null;
  return end.timestamp - group.events[0].timestamp;
}

/** 该事件所属调用的展示名；取消调用显式标注（F20） */
function rpcDisplayName(ev) {
  if (ev.service === '__stream' && ev.method === 'cancel') return '\\u26d4 __stream.cancel（取消调用）';
  return ev.service + '.' + ev.method;
}
`;
