/**
 * 本轮验证标注
 *
 * 有验证记录时展示「命令 + 退出码」；没有记录但本轮改过文件时提示「未验证」。
 * 纯问答（无文件改动）不展示，避免每条回复都挂一个无意义标签。
 */

import { Tag } from 'antd';
import type { MessageSnapshot } from '@/domain/conversation';

interface RunVerificationNoticeProps {
  message: MessageSnapshot;
}

export default function RunVerificationNotice({ message }: RunVerificationNoticeProps) {
  const verification = message.verification;

  if (verification) {
    if (verification.status === 'passed') {
      return (
        <div className="run-verification">
          <Tag color="success">已验证</Tag>
          <span className="run-verification-detail">
            {verification.command} · 退出码 {verification.exitCode ?? '未知'}
          </span>
        </div>
      );
    }
    if (verification.status === 'failed') {
      return (
        <div className="run-verification">
          <Tag color="error">验证未通过</Tag>
          <span className="run-verification-detail">
            {verification.command} · 退出码 {verification.exitCode ?? '未知'}
          </span>
        </div>
      );
    }
    // not_executed：命令匹配但执行被中断
    return (
      <div className="run-verification">
        <Tag>未验证</Tag>
        <span className="run-verification-detail">{verification.command}（执行被中断）</span>
      </div>
    );
  }

  if (message.filesChanged) {
    return (
      <div className="run-verification">
        <Tag>未验证</Tag>
        <span className="run-verification-detail">本轮改动了文件，但未执行验证命令</span>
      </div>
    );
  }

  return null;
}
