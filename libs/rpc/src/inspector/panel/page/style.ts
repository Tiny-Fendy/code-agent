/**
 * 面板样式（内联 CSS 常量）
 *
 * 只为 `panel/page/html.ts` 装配使用；配色与层级保持不变：
 * body #0a0e14 < .call-row #1b2433（hover #232f42）< .detail-row #212d41。
 */

export const PANEL_CSS = `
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
