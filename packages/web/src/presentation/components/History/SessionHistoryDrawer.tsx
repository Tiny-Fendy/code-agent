/**
 * 历史会话抽屉
 *
 * 数据来自 sessionHistoryStore；恢复失败信息随列表一起返回，在本面板顶部
 * 用 Alert 明示。右侧展示所选会话的只读流水，不切换主进程活动会话；
 * 顶栏「新建会话」走 chat.createSession 并复位主对话区。
 */

import { Alert, Button, Drawer, Empty, List, Spin, Tag, Typography } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { SessionStatus } from '@code-agent/contracts';
import { useSessionHistoryStore } from '@/presentation/store/sessionHistoryStore';
import { basename } from '@/domain/file/tree';

const { Text, Paragraph } = Typography;

function statusMeta(status: SessionStatus): { text: string; color: string } {
  switch (status) {
    case 'running':
      return { text: '进行中', color: 'processing' };
    case 'closed':
      return { text: '已关闭 · 只读', color: 'default' };
    default:
      return { text: '空闲', color: 'success' };
  }
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

export default function SessionHistoryDrawer() {
  const open = useSessionHistoryStore((s) => s.drawerOpen);
  const closeHistory = useSessionHistoryStore((s) => s.closeHistory);
  const sessions = useSessionHistoryStore((s) => s.sessions);
  const activeSessionId = useSessionHistoryStore((s) => s.activeSessionId);
  const recoveryFailure = useSessionHistoryStore((s) => s.recoveryFailure);
  const loading = useSessionHistoryStore((s) => s.loading);
  const error = useSessionHistoryStore((s) => s.error);
  const selectedSessionId = useSessionHistoryStore((s) => s.selectedSessionId);
  const transcript = useSessionHistoryStore((s) => s.transcript);
  const transcriptLoading = useSessionHistoryStore((s) => s.transcriptLoading);
  const creating = useSessionHistoryStore((s) => s.creating);
  const selectSession = useSessionHistoryStore((s) => s.selectSession);
  const createSession = useSessionHistoryStore((s) => s.createSession);

  return (
    <Drawer
      open={open}
      onClose={closeHistory}
      width={820}
      title="历史会话"
      className="session-history-drawer"
      extra={
        <Button
          type="primary"
          icon={<PlusOutlined />}
          loading={creating}
          onClick={() => {
            void createSession();
          }}
        >
          新建会话
        </Button>
      }
    >
      {recoveryFailure && (
        <Alert
          className="session-history-recovery"
          type="warning"
          showIcon
          message="上次启动时会话恢复失败，已回退为新会话"
          description={`${recoveryFailure.sessionId ? `会话 ${recoveryFailure.sessionId}：` : ''}${recoveryFailure.message}`}
        />
      )}

      {error && (
        <Alert className="session-history-error" type="error" showIcon message={error} />
      )}

      {loading ? (
        <div className="session-history-center">
          <Spin />
        </div>
      ) : sessions.length === 0 ? (
        <Empty description="暂无历史会话" />
      ) : (
        <div className="session-history-body">
          <List
            className="session-history-list"
            dataSource={sessions}
            renderItem={(session) => {
              const meta = statusMeta(session.status);
              return (
                <List.Item
                  className={`session-history-item${selectedSessionId === session.sessionId ? ' is-active' : ''}`}
                  onClick={() => {
                    void selectSession(session.sessionId);
                  }}
                >
                  <div className="session-history-item-body">
                    <div className="session-history-item-title">
                      <Text ellipsis>{session.model ?? '未知模型'}</Text>
                      {session.sessionId === activeSessionId && <Tag color="blue">当前</Tag>}
                      <Tag color={meta.color}>{meta.text}</Tag>
                    </div>
                    <Text type="secondary" className="session-history-item-meta">
                      {formatTime(session.updatedAt)} · {session.runCount} 轮 ·{' '}
                      {basename(session.workspace)}
                    </Text>
                  </div>
                </List.Item>
              );
            }}
          />

          <div className="session-history-transcript">
            {transcriptLoading ? (
              <div className="session-history-center">
                <Spin />
              </div>
            ) : transcript ? (
              <>
                <div className="session-history-transcript-head">
                  <Text strong>{transcript.sessionId}</Text>
                  <Tag color={statusMeta(transcript.status).color}>
                    {statusMeta(transcript.status).text}
                  </Tag>
                  <Text type="secondary">历史内容只读</Text>
                </div>
                {transcript.messages.length === 0 ? (
                  <Empty description="该会话没有可展示的消息（中断轮次只保留元信息）" />
                ) : (
                  <div className="session-history-messages">
                    {transcript.messages.map((message) => (
                      <div
                        key={message.id}
                        className={`session-history-message is-${message.role}`}
                      >
                        <div className="session-history-message-role">
                          {message.role === 'user' ? '我' : '助手'}
                        </div>
                        <Paragraph className="session-history-message-text">
                          {message.text}
                        </Paragraph>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <Empty description="选择左侧会话查看只读内容" />
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}
