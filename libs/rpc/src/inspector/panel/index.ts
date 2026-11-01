/**
 * 面板装配层（import electron，仅 dev 分支引用）
 *
 * 只负责按顺序调用三件事，自身不持有状态：
 * - protocol：scheme privileges 注册（app ready 前）与 protocol.handle（一次性）
 * - publisher：control 通道与订阅广播
 * - window：面板窗口创建 / 聚焦
 *
 * 行为契约见 002 spec F21 / D5.1 / D13 / D15。
 */

import { getMainTracer } from '../capture/main-tracer.js';
import { ensureControlHandler } from './publisher.js';
import { ensureProtocolHandler, registerInspectorSchemePrivileges } from './protocol.js';
import { ensurePanelWindow } from './window.js';

export { registerInspectorSchemePrivileges };

/** 打开面板（幂等：已打开则聚焦；F21/D15） */
export function openInspectorPanel(): void {
  if (process.env.NODE_ENV === 'production') return;

  ensureControlHandler(getMainTracer());
  ensureProtocolHandler();
  ensurePanelWindow();
}
