/**
 * 首次打开项目的验证命令确认条
 *
 * 只做一件事：把宿主探测到的建议命令交给用户确认一次。
 * 打开项目（工作区变化）时重新探测；用户「暂不」只是本次运行内的抑制。
 * 未打开项目时不探测——避免把应用自身的工作目录当成待配置仓库。
 */

import { useEffect, useState } from 'react';
import { Button, Input } from 'antd';
import { useProjectStore } from '@/presentation/store/projectStore';
import { useVerificationStore } from '@/presentation/store/verificationStore';

export default function VerificationPrompt() {
  const projectPath = useProjectStore((s) => s.projectPath);
  const status = useVerificationStore((s) => s.status);
  const suggestions = useVerificationStore((s) => s.suggestions);
  const dismissed = useVerificationStore((s) => s.dismissed);
  const saving = useVerificationStore((s) => s.saving);
  const error = useVerificationStore((s) => s.error);
  const load = useVerificationStore((s) => s.load);
  const confirm = useVerificationStore((s) => s.confirm);
  const dismiss = useVerificationStore((s) => s.dismiss);

  const [command, setCommand] = useState('');

  // 工作区变化即重新探测：`.agent/` 按仓库隔离，换项目不能沿用上一份建议
  useEffect(() => {
    if (projectPath) void load();
  }, [projectPath, load]);

  // 建议到达后回填首选命令；用户改写过的输入不覆盖（suggestions 引用仅在探测后变化）
  useEffect(() => {
    setCommand(suggestions[0]?.command ?? '');
  }, [suggestions]);

  if (!projectPath || status !== 'suggested' || dismissed) return null;

  const matched = suggestions.find((item) => item.command === command.trim());

  const handleConfirm = async () => {
    await confirm(command, matched?.source ?? 'manual');
  };

  return (
    <div className="verification-prompt">
      <div className="verification-prompt-row">
        <div className="verification-prompt-info">
          <div className="verification-prompt-title">确认本项目的验证命令</div>
          <div className="verification-prompt-detail">
            {matched ? matched.detail : '手工输入的验证命令'}
            ，确认后写入 .agent/（模型不可改），之后不再询问
          </div>
        </div>
        <Input
          size="small"
          className="verification-prompt-input"
          value={command}
          placeholder="例如 pnpm test"
          onChange={(event) => setCommand(event.target.value)}
          onPressEnter={() => void handleConfirm()}
        />
        <Button
          size="small"
          type="primary"
          loading={saving}
          disabled={!command.trim()}
          onClick={() => void handleConfirm()}
        >
          使用该命令
        </Button>
        <Button size="small" type="text" onClick={dismiss}>
          暂不
        </Button>
      </div>
      {error ? <div className="verification-prompt-error">写入失败：{error}</div> : null}
    </div>
  );
}
