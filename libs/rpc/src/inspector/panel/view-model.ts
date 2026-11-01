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

/**
 * 状态对应的 CSS 类名：白名单收敛，未知值回落 pending。
 * 状态值来自上报事件（运行期无类型约束），会拼进 class 属性，不能原样使用。
 */
function rpcStatusClass(status) {
  switch (status) {
    case 'ok':
    case 'error':
    case 'completed':
    case 'failed':
    case 'aborted':
    case 'stream':
    case 'pending':
      return status;
    default:
      return 'pending';
  }
}

function rpcIsStreamPhase(ev) {
  return ev.phase === 'stream-next' || ev.phase === 'stream-end';
}

/** 该事件所描述的数据流向：request 是 Renderer→Main，其余（响应 / 帧）是 Main→Renderer */
function rpcTransferOf(ev) {
  return ev.phase === 'request' ? 'Renderer \\u2192 Main' : 'Main \\u2192 Renderer';
}

/**
 * 组内指定阶段的事件：优先 renderer 侧，缺失时退回 main 侧。
 * 一次往返两侧各记一份 request / response，面板只展示一份（F16）。
 */
function rpcEventOf(group, phase) {
  var fallback = null;
  for (var i = 0; i < group.events.length; i++) {
    var ev = group.events[i];
    if (ev.phase !== phase) continue;
    if (ev.side === 'renderer') return ev;
    if (!fallback) fallback = ev;
  }
  return fallback;
}

/** 流帧：优先 renderer 侧，缺失时退回 main 侧（同样是两侧各记一份的去重规则） */
function rpcFramesOf(group) {
  var mine = [];
  var other = [];
  for (var i = 0; i < group.events.length; i++) {
    var ev = group.events[i];
    if (!rpcIsStreamPhase(ev)) continue;
    (ev.side === 'renderer' ? mine : other).push(ev);
  }
  return mine.length ? mine : other;
}

/** 调用起始时间：组内最早事件的时间戳 */
function rpcStartedAt(group) {
  var first = null;
  for (var i = 0; i < group.events.length; i++) {
    var ts = group.events[i].timestamp;
    if (first === null || ts < first) first = ts;
  }
  return first;
}

/** 调用级状态：流终局 > 有帧未终局 > 响应 ok / error > 进行中（D5.2） */
function rpcCallStatus(group) {
  var frames = rpcFramesOf(group);
  var end = null;
  for (var i = 0; i < frames.length; i++) {
    if (frames[i].phase === 'stream-end') end = frames[i];
  }
  if (end) return end.endStatus || 'end';
  if (frames.length) return 'stream';
  var resp = rpcEventOf(group, 'response');
  if (resp) return resp.ok === false ? 'error' : 'ok';
  return 'pending';
}

/** 调用总耗时：流取总耗时，Unary 取响应侧 duration（D5.2） */
function rpcCallDuration(group) {
  var frames = rpcFramesOf(group);
  for (var i = 0; i < frames.length; i++) {
    if (frames[i].phase === 'stream-end') return rpcTotalDuration(group);
  }
  var resp = rpcEventOf(group, 'response');
  return resp && typeof resp.duration === 'number' ? resp.duration : null;
}

/** 一次调用是否命中过滤器：服务 / 方法 / 调用级状态 / 调用级耗时 / 来源窗口 */
function rpcMatchesCall(group, filter) {
  if (!group || !group.events.length) return false;
  var head = group.events[0];
  if (filter.service && head.service.indexOf(filter.service) === -1) return false;
  if (filter.method && head.method.indexOf(filter.method) === -1) return false;
  if (filter.status && filter.status !== 'all' && rpcCallStatus(group) !== filter.status) return false;
  if (filter.minDuration) {
    var duration = rpcCallDuration(group);
    if (typeof duration !== 'number' || duration < filter.minDuration) return false;
  }
  if (filter.windowId !== null && filter.windowId !== undefined) {
    var hit = false;
    for (var i = 0; i < group.events.length; i++) {
      if (group.events[i].webContentsId === filter.windowId) { hit = true; break; }
    }
    if (!hit) return false;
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

/** 流的总耗时：末个 end 帧 timestamp − 组内最早事件 timestamp（D5.2） */
function rpcTotalDuration(group) {
  var end = null;
  var first = null;
  for (var i = 0; i < group.events.length; i++) {
    var ev = group.events[i];
    if (ev.phase === 'stream-end') end = ev;
    if (first === null || ev.timestamp < first) first = ev.timestamp;
  }
  if (!end || first === null) return null;
  return end.timestamp - first;
}

/** 该事件所属调用的展示名；取消调用显式标注（F20） */
function rpcDisplayName(ev) {
  if (ev.service === '__stream' && ev.method === 'cancel') return '\\u26d4 __stream.cancel（取消调用）';
  return ev.service + '.' + ev.method;
}

/** payload 渲染：纯对象按 2 空格缩进 JSON，简单类型原文 */
function rpcFormatPayload(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value, null, 2);
    } catch (e) {
      return String(value);
    }
  }
  return String(value);
}

/** payload 是否有内容可展示 */
function rpcHasPayload(value) {
  return value !== undefined && value !== null && rpcFormatPayload(value) !== '';
}

/* ---------- HTML 构建（纯字符串，可脱离 DOM 单测；DOM 读写留在面板脚本） ---------- */

/** HTML 转义：文本节点与双引号属性通用（& < > "） */
function rpcEscapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function rpcFmtDuration(ms) {
  return typeof ms === 'number' ? ms.toFixed(1) + ' ms' : '';
}

/** payload 手风琴的稳定 key：同一事件跨重渲染保持不变 */
function rpcEvKey(traceId, ev) {
  return traceId + '|' + ev.timestamp + '|' + ev.phase + '|' + ev.side;
}

function rpcParty(name) {
  return '<span class="party ' + name.toLowerCase() + '">' + name + '</span>';
}

function rpcFlowHtml(from, to, arrow) {
  return rpcParty(from) + '<span class="arrow">' + arrow + '</span>' + rpcParty(to);
}

/** 发送方 → 接收方单元格（进程全名 + 配色） */
function rpcTransferHtml(ev) {
  var parts = rpcTransferOf(ev).split(' \\u2192 ');
  return rpcFlowHtml(parts[0], parts[1], '\\u2192');
}

/** payload 独立一行：手风琴，默认收起（只显示切换标签），点击展开完整 JSON / 原文 */
function rpcRenderPayloadRow(traceId, ev, colspan, openPayload) {
  if (!rpcHasPayload(ev.payload)) return '';
  var key = rpcEvKey(traceId, ev);
  var open = openPayload.has(key);
  var body = open
    ? '<pre class="pfull">' + rpcEscapeHtml(rpcFormatPayload(ev.payload)) + '</pre>'
    : '';
  return '<tr class="prow"><td colspan="' + colspan + '">' +
    '<span class="ptoggle" data-key="' + rpcEscapeHtml(key) + '" data-open="' +
    (open ? 'true' : 'false') + '">' +
    (open ? '\\u25be' : '\\u25b8') + ' payload</span>' + body +
    '</td></tr>';
}

/** 详情行（嵌套表格里）：请求 / 响应 / 帧，各带 payload 手风琴 */
function rpcRenderDetailRow(traceId, label, ev, openPayload) {
  var st = rpcStatusOf(ev);
  var status = ev.phase === 'request' ? '' :
    '<span class="status ' + rpcStatusClass(st) + '">' + rpcEscapeHtml(st) + '</span>';
  return '<tr class="ev">' +
    '<td class="t">' + rpcFormatTime(ev.timestamp) + '</td>' +
    '<td class="phase">' + label + '</td>' +
    '<td class="flow">' + rpcTransferHtml(ev) + '</td>' +
    '<td>' + status + '</td>' +
    '<td class="dur">' + rpcFmtDuration(ev.duration) + '</td>' +
    '</tr>' + rpcRenderPayloadRow(traceId, ev, 5, openPayload);
}

/** 调用详情：一次往返的请求与响应，流式再追加帧；默认收起 */
function rpcRenderCallDetail(traceId, group, open, openPayload) {
  var rows = '';
  var req = rpcEventOf(group, 'request');
  if (req) rows += rpcRenderDetailRow(traceId, '请求', req, openPayload);
  var resp = rpcEventOf(group, 'response');
  if (resp) rows += rpcRenderDetailRow(traceId, '响应', resp, openPayload);
  var frames = rpcFramesOf(group);
  for (var i = 0; i < frames.length; i++) {
    rows += rpcRenderDetailRow(traceId, '帧', frames[i], openPayload);
  }
  return '<tr class="detail-row' + (open ? '' : ' hidden') + '"><td colspan="6">' +
    '<table class="events"><thead><tr>' +
    '<th>时间</th><th>阶段</th><th>发送方 → 接收方</th><th>状态</th><th>耗时</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table>' +
    '</td></tr>';
}

/** 主表一行 = 一次完整往返（请求 + 响应 + 流帧都收进详情） */
function rpcRenderCallRow(traceId, group, expanded, openPayload) {
  var open = expanded.has(traceId);
  var frames = rpcFramesOf(group);
  var status = rpcCallStatus(group);
  return '<tr class="call-row">' +
    '<td class="name">' + rpcEscapeHtml(rpcDisplayName(group.events[0])) +
      (frames.length ? '<span class="tag">流式帧 ' + frames.length + '</span>' : '') + '</td>' +
    '<td class="t">' + rpcFormatTime(rpcStartedAt(group)) + '</td>' +
    '<td class="flow">' + rpcFlowHtml('Renderer', 'Main', '\\u21c4') + '</td>' +
    '<td><span class="status ' + rpcStatusClass(status) + '">' + rpcEscapeHtml(status) + '</span></td>' +
    '<td class="dur">' + rpcFmtDuration(rpcCallDuration(group)) + '</td>' +
    '<td class="chev">' + (open ? '\\u25be' : '\\u25b8') + '</td>' +
    '</tr>' + rpcRenderCallDetail(traceId, group, open, openPayload);
}

/** 来源窗口下拉选项：id 来自上报事件，必须转义 */
function rpcRenderWindowOptionsHtml(windows) {
  var html = '<option value="">全部窗口</option>';
  windows.slice().sort(function (a, b) { return a - b; }).forEach(function (id) {
    html += '<option value="' + rpcEscapeHtml(id) + '">窗口 ' + rpcEscapeHtml(id) + '</option>';
  });
  return html;
}
`;
