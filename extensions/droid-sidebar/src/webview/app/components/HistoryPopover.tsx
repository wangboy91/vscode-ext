import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, History, Trash2 } from 'lucide-react';
import { SessionSummary } from '../../../protocol/types';

interface Props {
  open: boolean;
  sessions: SessionSummary[];
  activeSessionId?: string;
  onSelect: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  onClose: () => void;
}

function formatRelativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return new Date(ts).toLocaleDateString();
}

export const HistoryPopover: React.FC<Props> = ({
  open,
  sessions,
  activeSessionId,
  onSelect,
  onDelete,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const focusTimer = setTimeout(() => inputRef.current?.focus(), 30);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        !target.closest('[data-history-trigger="true"]')
      ) {
        onClose();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [open, onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        (s.title || '').toLowerCase().includes(q) ||
        (s.preview || '').toLowerCase().includes(q)
    );
  }, [sessions, query]);

  if (!open) return null;

  return (
    <div className="history-popover" ref={popoverRef}>
      <div className="history-search-row">
        <Search size={14} className="history-search-icon" />
        <input
          ref={inputRef}
          type="text"
          className="history-search-input"
          placeholder="搜索最近聊天"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="history-list">
        {filtered.length === 0 ? (
          <div className="history-empty">
            <History size={18} />
            <span>{query.trim() ? '没有匹配的会话记录' : '当前工作区暂无历史会话'}</span>
          </div>
        ) : (
          filtered.map((s) => {
            const isActive = s.id === activeSessionId;
            return (
              <div
                key={s.id}
                className={`history-item ${isActive ? 'is-active' : ''}`}
                onClick={() => onSelect(s.id)}
              >
                <span className="history-item-title" title={s.title}>
                  {s.title || '未命名会话'}
                </span>
                <span className="history-item-right">
                  <span className="history-item-time">{formatRelativeTime(s.updatedAt)}</span>
                  <button
                    type="button"
                    className="history-item-delete"
                    title="从列表移除"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(s.id);
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
