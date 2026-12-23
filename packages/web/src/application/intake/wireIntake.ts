/**
 * 传输层事件 → 对话领域意图的防腐层（ACL）
 *
 * 本文件是 web 中唯一 import `AgentEvent` / `SendResult` 的地方：
 * 进程边界传来的是「过程协议」，领域只认自己的意图方法
 * （appendText / openToolCall / awaitToolConfirm …），
 * 因此所有字段名、缺失语义的差异都在这里一次性抹平。
 *
 * 约定：未识别的新事件类型安全忽略 —— 上游协议演进不应让界面崩溃。
 */

import type { AgentEvent, ChatSendResult, ToolResult } from '@code-agent/contracts';
import type {
  ChangeSetEvidence,
  Conversation,
  LlmFailureDetails,
  ToolOutcome,
  RunOutcome,
  VerificationEvidence,
} from '@/domain/conversation';

/** 流终局：与 RPC 协议的 StreamEnd 结构一致，但只保留 web 需要的字段 */
export type ChatStreamEnd =
  | { status: 'completed'; result: ChatSendResult }
  | { status: 'failed'; error: { code: string; message: string } }
  | { status: 'aborted' };

/** 工具结果 → 领域投影（ToolResult 与 ToolOutcome 结构相同，仍显式投影以隔离未来差异） */
export function toToolOutcome(result: ToolResult): ToolOutcome {
  return {
    success: result.success,
    content: result.content,
    ...(result.error ? { error: result.error } : {}),
    ...(result.interrupted ? { interrupted: true } : {}),
  };
}

/** 终局证据 → 领域投影（只保留徽标需要的命令与退出码） */
function toVerificationEvidence(
  verification: ChatSendResult['verification'],
): VerificationEvidence | undefined {
  if (!verification) return undefined;
  return {
    status: verification.status,
    command: verification.command,
    exitCode: verification.exitCode,
  };
}

/** 变更集 → 领域投影（空文件列表视为无变更） */
function toChangeSetEvidence(
  changeSet: ChatSendResult['changeSet'],
): ChangeSetEvidence | undefined {
  if (!changeSet || changeSet.files.length === 0) return undefined;
  return { snapshotId: changeSet.snapshotId, files: [...changeSet.files] };
}

/** SendResult → 轮次终局（completed / finished 都算正常完成） */
export function toRunOutcome(result: ChatSendResult): RunOutcome {
  const changeSet = toChangeSetEvidence(result.changeSet);
  const evidence = {
    // 宿主 runId 必须贯通：差异 / 轨迹 / 回滚都按它索引
    hostRunId: result.runId,
    ...(result.verification
      ? { verification: toVerificationEvidence(result.verification) }
      : {}),
    ...(result.filesChanged ? { filesChanged: true } : {}),
    ...(changeSet ? { changeSet } : {}),
  };
  switch (result.status) {
    case 'llmFailed': {
      const details: LlmFailureDetails = {};
      if (result.kind) details.errorKind = result.kind;
      if (result.retryable !== undefined) details.retryable = result.retryable;
      if (result.attempts !== undefined) details.attempts = result.attempts;
      if (result.hint) details.hint = result.hint;
      return { kind: 'llmFailed', message: result.message, ...details, ...evidence };
    }
    case 'maxSteps':
      return { kind: 'maxSteps', ...evidence };
    case 'aborted':
      return { kind: 'aborted', ...evidence };
    case 'completed':
    case 'finished':
      return { kind: 'done', ...evidence };
  }
}

/** 单个过程事件 → 聚合意图方法（runId 决定事件归属的轮次） */
export function applyWireEvent(conv: Conversation, runId: string, event: AgentEvent): void {
  switch (event.type) {
    case 'text_delta':
      conv.appendText(runId, event.data.delta);
      break;

    case 'tool_call_delta':
      for (const tc of event.data.toolCalls) {
        conv.appendToolCallArguments(runId, tc.id, tc.name, tc.arguments);
      }
      break;

    case 'tool_call_start':
      // start 携带完整参数对象，是权威数据：交给 open 覆盖此前增量
      conv.openToolCall(
        runId,
        event.data.toolCallId,
        event.data.toolName,
        JSON.stringify(event.data.arguments, null, 2),
        event.data.destructive,
      );
      break;

    case 'tool_call_confirm':
      conv.awaitToolConfirm(
        runId,
        event.data.toolCallId,
        event.data.toolName,
        JSON.stringify(event.data.arguments, null, 2),
        event.data.destructive,
      );
      break;

    case 'tool_call_result':
      conv.completeToolCall(
        runId,
        event.data.toolCallId,
        toToolOutcome(event.data.result),
      );
      break;

    case 'message_complete':
      // 本步 LLM 响应收口，下个事件会新开一条助手消息
      conv.closeMessage(runId);
      break;

    case 'context_compact':
      // 界面暂不展示压缩详情
      break;

    case 'todo_updated':
      // 清单是会话级资产：整体替换（与内核全量替换语义一致）
      conv.setTodos(
        event.data.todos.map((todo) => ({ content: todo.content, status: todo.status })),
      );
      break;

    case 'llm_retry':
      // 自动重试：丢弃已收到的半截输出，改写为可感知的重试提示
      conv.noteLlmRetry(runId, event.data);
      break;
  }
}

/** 业务阻断类 RPC 错误：会话被占用 / 已关闭，重发同一输入只会再次失败 */
const NON_RETRYABLE_RPC_CODES = new Set(['chat.BUSY', 'chat.CLOSED']);

/** 流终局 → 轮次收口（含 RPC 层失败与中断） */
export function endTurnFromWire(
  conv: Conversation,
  runId: string,
  end: ChatStreamEnd,
): void {
  switch (end.status) {
    case 'completed':
      conv.endRun(runId, toRunOutcome(end.result));
      break;
    case 'failed':
      conv.endRun(runId, {
        kind: 'rpcFailed',
        message: end.error.message,
        ...(NON_RETRYABLE_RPC_CODES.has(end.error.code) ? { retryable: false } : {}),
      });
      break;
    case 'aborted':
      conv.endRun(runId, { kind: 'aborted' });
      break;
  }
}
