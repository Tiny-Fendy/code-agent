/**
 * 面板页面外壳（内存 HTML 字符串，零外部资源、零 UI 框架；F15 / D7）
 *
 * 经 `protocol.handle('rpc-inspector')` 直接服务，不走 fs 资产管道（D13）。
 * 只负责装配：`<style>` + DOM 骨架 + 三段脚本，业务逻辑分别在
 * view-model.ts / render.ts / app.ts（004 3.4）。
 *
 * 表格结构：一行 = 一次完整往返（类比 DevTools Network 的一条请求）；
 * 展开后为嵌套表格，依次列出「请求 / 响应 / 流帧」，payload 再各自折叠（对象按 JSON 缩进）。
 */

import { APP_JS } from './app.js';
import { RENDER_JS } from './render.js';
import { PANEL_CSS } from './style.js';
import { VIEW_MODEL_JS } from './view-model.js';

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
(function () {
${VIEW_MODEL_JS}
${RENDER_JS}
${APP_JS}
})();
</script>
</body>
</html>`;
