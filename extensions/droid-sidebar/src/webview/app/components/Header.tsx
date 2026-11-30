import React from 'react';
import { History, Settings, SquarePen, RotateCw, Plug } from 'lucide-react';
import { DroidMcpSummary, DroidTokenUsage } from '../../../protocol/types';

interface Props {
  title: string;
  historyOpen: boolean;
  connectionState: 'disconnected' | 'connecting' | 'ready' | 'error';
  mcpSummary?: DroidMcpSummary;
  tokenUsage?: DroidTokenUsage;
  onToggleHistory: () => void;
  onOpenSettings: () => void;
  onNewSession: () => void;
  onRestart: () => void;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export const Header: React.FC<Props> = ({
  title,
  historyOpen,
  connectionState,
  mcpSummary,
  tokenUsage,
  onToggleHistory,
  onOpenSettings,
  onNewSession,
  onRestart,
}) => {
  const totalTokens = tokenUsage
    ? (tokenUsage.inputTokens || 0) + (tokenUsage.outputTokens || 0)
    : 0;

  return (
    <header className="droid-header">
      <div className="droid-header-left">
        <span className="droid-header-title" title={title}>
          {title || '聊天'}
        </span>
      </div>

      <div className="droid-header-right">
        {mcpSummary && mcpSummary.total > 0 && (
          <span
            className="header-pill"
            title={`MCP 已连接 ${mcpSummary.connected}/${mcpSummary.total}`}
          >
            <Plug size={11} />
            <span>{mcpSummary.connected}/{mcpSummary.total}</span>
          </span>
        )}
        {totalTokens > 0 && (
          <span className="header-pill" title="累计 Token 消耗">
            {formatTokens(totalTokens)} tok
          </span>
        )}
        <button
          type="button"
          data-history-trigger="true"
          className={`header-icon-btn ${historyOpen ? 'is-active' : ''}`}
          onClick={onToggleHistory}
          title="最近会话记录"
        >
          <History size={15} />
        </button>
        <button
          type="button"
          className="header-icon-btn"
          onClick={onOpenSettings}
          title="插件设置"
        >
          <Settings size={14} />
        </button>
        <button
          type="button"
          className="header-icon-btn"
          onClick={onNewSession}
          title="新建聊天"
        >
          <SquarePen size={14} />
        </button>
        {connectionState === 'error' && (
          <button
            type="button"
            className="header-icon-btn"
            onClick={onRestart}
            title="重连 Droid"
          >
            <RotateCw size={13} />
          </button>
        )}
      </div>
    </header>
  );
};
