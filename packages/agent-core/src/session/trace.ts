/**
 * 运行轨迹投影（第七期 7.8）
 *
 * 内核只负责「把过程事件压成结构元数据」，不碰文件、不碰展示：
 * - 丢弃 `text_delta` 与 `tool_call_delta`（流式增量会放大体积且无审阅价值）；
 * - 丢弃工具参数与工具输出正文，只保留成功 / 中断 / 字符数等结构标记；
 * - `run_start` / `end` 由 Session 在轮次边界写入，保证轨迹首尾可判定。
 *
 * 落盘位置、fsync 时机与保留策略由宿主的 `RunTraceSink` 实现决定。
 */

import type { AgentEvent } from '../agent/events.js';
import type { ErrorKind } from '../errors/kinds.js';
import type { RunOutcome } from './types.js';

/** 单条轨迹：全部字段为基础类型，可直接 JSON 序列化 */
export type TraceEntry =
  | { type: 'run_start'; at: number; index: number }
  | {
      type: 'step';
      at: number;
      step: number;
      attempt: number;
      /** 该步文本字符数（不落正文） */
      textChars: number;
      /** 该步声明的工具调用数量 */
      toolCalls: number;
    }
  | { type: 'retry'; at: number; step: number; attempt: number; kind: ErrorKind; delayMs: number }
  | { type: 'compact'; at: number; before: number; after: number }
  | { type: 'tool_start'; at: number; toolCallId: string; toolName: string }
  | { type: 'tool_confirm'; at: number; toolCallId: string; toolName: string }
  | {
      type: 'tool_end';
      at: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      /** 结果字符数（不落正文） */
      chars: number;
      interrupted?: boolean;
      /** 从 tool_start 到 tool_end 的耗时 */
      durationMs?: number;
    }
  | {
      type: 'end';
      at: number;
      status: RunOutcome['status'];
      steps?: number;
      durationMs: number;
    };

/** 轨迹写入端口：宿主实现落盘与 fsync，内核只调用 */
export interface RunTraceSink {
  record(sessionId: string, runId: string, entry: TraceEntry): Promise<void> | void;
}

/**
 * 有状态投影器：一次 Run 一个实例
 *
 * 需要状态的原因只有两处：工具耗时（start → end）与落盘顺序；其余投影是纯函数。
 */
export class TraceProjector {
  private readonly toolStarts = new Map<string, number>();

  /** 轮次开始标记 */
  start(index: number, at: number): TraceEntry {
    return { type: 'run_start', at, index };
  }

  /** 事件投影；无审阅价值的增量事件返回 null */
  project(event: AgentEvent, at: number): TraceEntry | null {
    switch (event.type) {
      case 'text_delta':
      case 'tool_call_delta':
      case 'todo_updated':
        // 增量文本与清单快照对审阅无价值：清单变化可由对应的 todo_write 工具轨迹推出
        return null;

      case 'message_complete':
        return {
          type: 'step',
          at,
          step: event.data.step,
          attempt: event.data.attempt,
          textChars: event.data.message.content.length,
          toolCalls: event.data.message.toolCalls?.length ?? 0,
        };

      case 'llm_retry':
        return {
          type: 'retry',
          at,
          step: event.data.step,
          attempt: event.data.attempt,
          kind: event.data.kind,
          delayMs: event.data.delayMs,
        };

      case 'context_compact':
        return { type: 'compact', at, before: event.data.before, after: event.data.after };

      case 'tool_call_start':
        this.toolStarts.set(event.data.toolCallId, at);
        return {
          type: 'tool_start',
          at,
          toolCallId: event.data.toolCallId,
          toolName: event.data.toolName,
        };

      case 'tool_call_confirm':
        return {
          type: 'tool_confirm',
          at,
          toolCallId: event.data.toolCallId,
          toolName: event.data.toolName,
        };

      case 'tool_call_result': {
        const startedAt = this.toolStarts.get(event.data.toolCallId);
        this.toolStarts.delete(event.data.toolCallId);
        return {
          type: 'tool_end',
          at,
          toolCallId: event.data.toolCallId,
          toolName: event.data.toolName,
          ok: event.data.result.success,
          chars: event.data.result.content.length,
          ...(event.data.result.interrupted ? { interrupted: true } : {}),
          ...(startedAt === undefined ? {} : { durationMs: Math.max(0, at - startedAt) }),
        };
      }
    }
  }

  /** 轮次终局标记：正常与中断都写，崩溃判定据此区分 */
  end(outcome: RunOutcome, at: number, startedAt: number): TraceEntry {
    const steps = 'steps' in outcome ? outcome.steps : undefined;
    return {
      type: 'end',
      at,
      status: outcome.status,
      ...(steps === undefined ? {} : { steps }),
      durationMs: Math.max(0, at - startedAt),
    };
  }
}
