import React from 'react';
import { MessageSquare, Plus, Trash2 } from 'lucide-react';
import { SessionSummary } from '../../../protocol/types';

interface Props {
  sessions: SessionSummary[];
  activeSessionId?: string;
  onSelect: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  onNew: () => void;
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ts).toLocaleDateString();
}

export const SessionList: React.FC<Props> = ({
  sessions,
  activeSessionId,
  onSelect,
  onDelete,
  onNew,
}) => {
  return (
    <div className="session-list-view">
      <div className="session-list-actions">
        <button type="button" className="primary-full-btn" onClick={onNew}>
          <Plus size={14} />
          <span>新建会话</span>
        </button>
      </div>

      {sessions.length === 0 ? (
        <div className="empty-sessions">
          <MessageSquare size={24} />
          <p>当前工作区暂无历史会话</p>
        </div>
      ) : (
        <div className="session-list-items">
          {sessions.map((s) => {
            const isActive = s.id === activeSessionId;
            return (
              <div
                key={s.id}
                className={`session-row ${isActive ? 'is-active' : ''}`}
                onClick={() => onSelect(s.id)}
              >
                <div className="session-row-main">
                  <div className="session-row-title">{s.title || '未命名会话'}</div>
                  {s.preview && <div className="session-row-preview">{s.preview}</div>}
                  <div className="session-row-meta">{formatRelativeTime(s.updatedAt)}</div>
                </div>
                <button
                  type="button"
                  className="session-delete-btn"
                  title="删除记录"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(s.id);
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
