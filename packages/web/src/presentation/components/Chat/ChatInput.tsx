/**
 * 对话输入区
 *
 * 结构：外层 box 负责边框与聚焦态，内部纵向排列为
 *   TextArea（无边框） + 底部工具栏（左侧保留区 + 右侧操作按钮）。
 * 发送/停止均为圆形 icon 按钮，置于右下角。
 * 流式中时发送按钮变为停止按钮；支持 Enter 发送、Shift+Enter 换行。
 */

import { useState } from 'react';
import { Input, Popover, Segmented } from 'antd';
import { ProfileOutlined, SendOutlined, StopOutlined } from '@ant-design/icons';
import { useChatStream } from '@/presentation/hooks/useChatStream';
import type { AgentMode, TodoSnapshot } from '@/domain/conversation';

const { TextArea } = Input;

/**
 * 单条消息字符上限。
 *
 * 依据：Agent 默认上下文预算 8000 token（ContextManager.DEFAULT_MAX_TOKENS），
 * 按 CJK 约 1.5 字符/token 估算，1 万字符 ≈ 6.7k token，已占满大半窗口；
 * 再大就会把工具结果和历史挤出去，且单条用户消息无法被压缩策略回收。
 * 纯代码/英文约 4 字符/token，1 万字符仅约 2.5k token，仍够粘贴中等规模片段。
 */
const MAX_INPUT_CHARS = 10_000;

/** 接近上限时才显示计数，平时不占视觉空间 */
const COUNT_VISIBLE_THRESHOLD = 8_000;

/**
 * 开发态演示场景：与 packages/electron-main/dev/mock-script.json 的 trigger 对应。
 * 仅在 Vite dev 下渲染，生产构建不展示；点击即发送固定话术。
 */
const DEV_SCENARIOS = [
  '基础流程',
  '错误重试',
  '服务端重试',
  '鉴权失败',
  '流式中断',
  '确认中中断',
  '工具中断',
  '工具拒绝',
  '提问',
  '长输出',
  '危险命令',
  '受保护目录',
  '会话恢复',
  '项目记忆',
  '压缩演示',
  '任务清单',
] as const;

/** 清单状态标记（与 todo_write 的工具回显一致） */
const TODO_MARK: Record<TodoSnapshot['status'], string> = {
  pending: '○',
  in_progress: '⟳',
  completed: '✓',
};

/** 任务清单浮层内容 */
function TodoList({ todos }: { todos: TodoSnapshot[] }) {
  return (
    <ul className="chat-todo-list">
      {todos.map((todo) => (
        <li key={`${todo.status}:${todo.content}`} className={`chat-todo-item is-${todo.status}`}>
          <span className="chat-todo-mark">{TODO_MARK[todo.status]}</span>
          <span>{todo.content}</span>
        </li>
      ))}
    </ul>
  );
}

export default function ChatInput() {
  const [value, setValue] = useState('');
  const [modeBusy, setModeBusy] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const { send, stop, isStreaming, mode, todos, setMode } = useChatStream();
  const charCount = value.length;
  const showCount = charCount > COUNT_VISIBLE_THRESHOLD;
  const showScenarios = import.meta.env.DEV && !isStreaming;

  const doneCount = todos.filter((todo) => todo.status === 'completed').length;
  const doingCount = todos.filter((todo) => todo.status === 'in_progress').length;

  /**
   * 切换模式：流式中禁止（内核也只在 idle 接受）
   *
   * 失败时保留原模式并提示——领域状态只在主进程确认后才更新。
   */
  const handleModeChange = (next: string) => {
    const target = next as AgentMode;
    if (isStreaming || modeBusy || target === mode) return;
    setModeError(null);
    setModeBusy(true);
    setMode(target)
      .catch((err: unknown) => {
        setModeError(err instanceof Error ? err.message : '切换模式失败');
      })
      .finally(() => setModeBusy(false));
  };

  const handleSend = () => {
    if (isStreaming) return;
    const text = value.trim();
    if (!text) return;
    send(text);
    setValue('');
  };

  /** 演示场景一键发送：不经过输入框，直接作为一条用户消息发出 */
  const handleScenario = (prompt: string) => {
    if (isStreaming) return;
    send(prompt);
    setValue('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="chat-input">
      {showScenarios && (
        <div className="chat-input-scenarios" aria-label="开发演示场景">
          {DEV_SCENARIOS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="chat-scenario-chip"
              onClick={() => handleScenario(prompt)}
            >
              {prompt}
            </button>
          ))}
        </div>
      )}
      <div className="chat-input-box">
        <TextArea
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={isStreaming ? '正在生成回复…' : '输入消息，Enter 发送，Shift+Enter 换行'}
          disabled={isStreaming}
          autoSize={{ minRows: 3, maxRows: 10 }}
          maxLength={MAX_INPUT_CHARS}
          variant="borderless"
        />
        <div className="chat-input-toolbar">
          <div className="chat-input-toolbar-left">
            <Segmented
              size="small"
              value={mode}
              disabled={isStreaming || modeBusy}
              options={[
                { label: 'Plan', value: 'plan' },
                { label: 'Build', value: 'build' },
              ]}
              onChange={(next) => handleModeChange(String(next))}
              title={
                mode === 'plan'
                  ? 'Plan：只读规划，写工具不可用'
                  : 'Build：可写模式，按权限与确认执行'
              }
            />
            {todos.length > 0 && (
              <Popover
                placement="topLeft"
                title="任务清单"
                content={<TodoList todos={todos} />}
                trigger="click"
              >
                <button type="button" className="chat-todo-trigger" aria-label="任务清单">
                  <ProfileOutlined />
                  <span>
                    任务 {doneCount}/{todos.length}
                    {doingCount > 0 ? ` · 进行中 ${doingCount}` : ''}
                  </span>
                </button>
              </Popover>
            )}
            {modeError && <span className="chat-input-mode-error">切换失败：{modeError}</span>}
            {showCount && (
              <span
                className={`chat-input-count ${charCount >= MAX_INPUT_CHARS ? 'chat-input-count-exceed' : ''}`}
              >
                {charCount} / {MAX_INPUT_CHARS}
              </span>
            )}
          </div>
          <div className="chat-input-toolbar-right">
            {isStreaming ? (
              <button
                type="button"
                className="chat-input-btn chat-input-btn-stop"
                onClick={stop}
                aria-label="停止"
              >
                <StopOutlined />
              </button>
            ) : (
              <button
                type="button"
                className="chat-input-btn chat-input-btn-send"
                onClick={handleSend}
                disabled={!value.trim()}
                aria-label="发送"
              >
                <SendOutlined />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
