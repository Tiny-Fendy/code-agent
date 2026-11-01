/**
 * main 侧埋点聚合（import electron，仅 dev 守卫分支引用）
 *
 * - `ipcMain.on(INSPECTOR_UPLOAD)` 接收 preload 上报事件，标注来源窗口后写入 tracer
 * - `wrapEmitter` 包装 `sender.send`：每个流帧先 record 再原样发送（emitter.ts）
 * - 模块级幂等：重复 initMainInspector() 返回同一实例，不重复注册监听
 */

import { ipcMain } from 'electron';
import type { DispatchInspector, InvokeSenderLike } from '../../main/dispatch-handler.js';
import { INSPECTOR_UPLOAD } from '../core/channels.js';
import { createTraceEmitter } from './emitter.js';
import { getMainTracer } from './main-tracer.js';
import { sanitizeTraceEvent } from '../core/sanitize.js';
import type { RpcTracer } from '../core/tracer.js';

export interface MainInspector extends DispatchInspector {
  tracer: RpcTracer;
}

let singleton: MainInspector | null = null;

/** 初始化（模块级幂等）：注册 upload 监听并返回聚合入口 */
export function initMainInspector(): MainInspector {
  if (singleton) return singleton;

  const tracer = getMainTracer();

  ipcMain.on(INSPECTOR_UPLOAD, (event, payload: unknown) => {
    // 上报属跨信任边界数据：先按事件模型重建，非法形状直接丢弃（D19）
    const traceEvent = sanitizeTraceEvent(payload);
    if (!traceEvent) return;
    // preload 不知道自己的窗口 id，由 main 在接收处补写（F8），且覆盖上报值
    tracer.record({ ...traceEvent, webContentsId: event.sender.id });
  });

  singleton = {
    tracer,
    record(event) {
      tracer.record(event);
    },
    wrapEmitter(sender: InvokeSenderLike, req) {
      return createTraceEmitter((event) => tracer.record(event), sender, req);
    },
  };

  return singleton;
}

/** 供面板/自定义消费者读取聚合源（spec F14） */
export function getMainInspector(): MainInspector | null {
  return singleton;
}
