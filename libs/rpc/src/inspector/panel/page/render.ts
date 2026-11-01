/**
 * 面板渲染段（展示值 → HTML 片段）
 *
 * 纯字符串函数：不读模块级状态、不访问 DOM；展开态由控制器作为显式参数传入
 * （`open` 为本次调用是否展开，`openPayload` 为 payload key 集合）。
 * 与 view-model.ts 合并内联进面板页面（`VIEW_MODEL_JS → RENDER_JS → APP_JS`，004 3.4）。
 * 单测用 `new Function(VIEW_MODEL_JS + RENDER_JS + ...)` 求值后断言（D17）。
 */

export const RENDER_JS = `
/* ---------- HTML 构建（纯字符串，可脱离 DOM 单测；DOM 读写留在 app.ts） ---------- */

/** HTML 转义：文本节点与双引号属性通用（& < > "） */
function rpcEscapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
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

/** 调用详情：一次往返的请求与响应，流式再追加帧（展开态由 open 显式传入） */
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
function rpcRenderCallRow(traceId, group, open, openPayload) {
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
