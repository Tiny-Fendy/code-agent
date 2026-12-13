/**
 * 项目记忆超长提示
 *
 * 宿主在新建会话时读取 `AGENTS.md`；超过注入上限时内核不注入、也不截断，
 * 只带 `oversized` 标记。这里提示用户精简后新建会话，避免以为记忆已生效。
 */

import { Alert } from 'antd';
import { useChatStore } from '@/presentation/store/chatStore';

export default function ProjectMemoryNotice() {
  const oversized = useChatStore((s) => s.projectMemoryOversized);
  if (!oversized) return null;

  return (
    <Alert
      className="project-memory-notice"
      type="warning"
      showIcon
      message="项目记忆（AGENTS.md）超长，未注入本轮上下文"
      description="请精简该文件后新建会话，新的记忆内容才会生效。"
    />
  );
}
