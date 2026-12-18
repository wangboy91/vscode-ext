import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Search,
  Eye,
  Check,
  Terminal,
  ExternalLink,
  Loader2,
  Plug,
  Play,
} from 'lucide-react';
import { CommandModalData } from '../../../protocol/types';

interface Props {
  modal: CommandModalData | null;
  onClose: () => void;
  onOpenFile: (filePath: string) => void;
  onSelectModel: (modelId: string) => void;
  onRunCommand: (name: string) => void;
  onInsertSkill: (skillName: string) => void;
  onOpenTerminal: (initialCommand?: string) => void;
  onOpenUrl: (url: string) => void;
}

export const CommandModal: React.FC<Props> = ({
  modal,
  onClose,
  onOpenFile,
  onSelectModel,
  onRunCommand,
  onInsertSkill,
  onOpenTerminal,
  onOpenUrl,
}) => {
  const [query, setQuery] = useState('');

  useEffect(() => {
    setQuery('');
    if (!modal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modal, onClose]);

  const filteredSkills = useMemo(() => {
    if (!modal || modal.kind !== 'skills') return [];
    const q = query.trim().toLowerCase();
    if (!q) return modal.skills;
    return modal.skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
    );
  }, [modal, query]);

  const filteredModels = useMemo(() => {
    if (!modal || modal.kind !== 'models') return [];
    const q = query.trim().toLowerCase();
    if (!q) return modal.models;
    return modal.models.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.modelProvider.toLowerCase().includes(q)
    );
  }, [modal, query]);

  if (!modal) return null;

  return (
    <div className="cmd-modal-backdrop" onMouseDown={onClose}>
      <div className="cmd-modal-card" onMouseDown={(e) => e.stopPropagation()}>
        <div className="cmd-modal-header">
          <span className="cmd-modal-title">{modal.title}</span>
          <button
            type="button"
            className="header-icon-btn"
            onClick={onClose}
            title="关闭 (Esc)"
          >
            <X size={15} />
          </button>
        </div>

        {(modal.kind === 'skills' || modal.kind === 'models') && (
          <div className="cmd-modal-search">
            <Search size={13} className="history-search-icon" />
            <input
              type="text"
              className="history-search-input"
              placeholder={modal.kind === 'skills' ? '搜索技能名称或描述...' : '搜索模型名称或提供商...'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          </div>
        )}

        <div className="cmd-modal-body">
          {modal.kind === 'status' && (
            <div className="cmd-kv-list">
              {modal.rows.map((row) => (
                <div key={row.label} className="cmd-kv-row">
                  <span className="cmd-kv-label">{row.label}</span>
                  <span className={`cmd-kv-value ${row.mono ? 'is-mono' : ''}`}>
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
          )}

          {modal.kind === 'limits' && (
            <div className="cmd-limits-body">
              <div className="cmd-kv-list">
                {modal.rows.map((row) => (
                  <div key={row.label} className="cmd-kv-row">
                    <span className="cmd-kv-label">{row.label}</span>
                    <span className={`cmd-kv-value ${row.mono ? 'is-mono' : ''}`}>
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>
              <p className="cmd-modal-note">{modal.note}</p>
              <div className="cmd-modal-actions">
                <button
                  type="button"
                  className="perm-btn perm-allow"
                  onClick={() => {
                    onClose();
                    onOpenTerminal('droid');
                  }}
                >
                  <Terminal size={13} />
                  <span>在终端打开 Droid TUI</span>
                </button>
                <button
                  type="button"
                  className="perm-btn"
                  onClick={() => {
                    onClose();
                    onOpenUrl(modal.billingUrl);
                  }}
                >
                  <ExternalLink size={13} />
                  <span>打开 Factory 账单页</span>
                </button>
              </div>
            </div>
          )}

          {modal.kind === 'cli_output' && (
            <div className="cmd-cli-body">
              <div className="cmd-cli-bar">
                <Terminal size={12} />
                <span>$ {modal.command}</span>
                {modal.loading && <Loader2 size={12} className="spin" />}
              </div>
              <pre className={`cmd-cli-pre ${modal.isError ? 'is-error' : ''}`}>
                {modal.output}
              </pre>
            </div>
          )}

          {modal.kind === 'mcp' && (
            <div className="cmd-mcp-body">
              {modal.servers.length === 0 ? (
                <div className="cmd-empty-box">
                  <Plug size={18} />
                  <p>当前未配置或未连接任何 MCP 服务器。</p>
                  <button
                    type="button"
                    className="perm-btn"
                    onClick={() => {
                      onClose();
                      onOpenTerminal('droid mcp');
                    }}
                  >
                    <Terminal size={12} />
                    <span>在终端运行 droid mcp</span>
                  </button>
                </div>
              ) : (
                <div className="cmd-list">
                  {modal.servers.map((s) => (
                    <div key={s.name} className="cmd-list-row">
                      <div className="cmd-list-main">
                        <div className="cmd-list-name">{s.name}</div>
                        {s.detail && <div className="cmd-list-desc">{s.detail}</div>}
                      </div>
                      <span className={`cmd-badge status-${s.status.toLowerCase()}`}>
                        {s.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {modal.kind === 'models' && (
            <div className="cmd-list">
              {filteredModels.map((m) => {
                const isActive = m.modelId === modal.currentModelId;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`cmd-list-row is-clickable ${isActive ? 'is-active' : ''}`}
                    onClick={() => {
                      onSelectModel(m.modelId);
                      onClose();
                    }}
                  >
                    <div className="cmd-list-main">
                      <div className="cmd-list-name">
                        <span>{m.displayName}</span>
                        {m.tokenMultiplier !== undefined && (
                          <span className="cmd-pill">{m.tokenMultiplier}x</span>
                        )}
                      </div>
                      <div className="cmd-list-desc">
                        {m.modelId} · 推理: {(m.supportedReasoningEfforts || []).join(' / ')}
                      </div>
                    </div>
                    {isActive && <Check size={14} className="cmd-check-icon" />}
                  </button>
                );
              })}
            </div>
          )}

          {modal.kind === 'skills' && (
            <div className="cmd-list">
              {filteredSkills.length === 0 ? (
                <div className="cmd-empty-box">没有匹配的技能</div>
              ) : (
                filteredSkills.map((sk) => (
                  <div key={sk.name} className="cmd-list-row">
                    <div className="cmd-list-main">
                      <div className="cmd-list-name">
                        <span className="is-mono">/{sk.name}</span>
                        <span className="cmd-pill">
                          {sk.group === 'custom_skill' ? '个人/项目' : '内置'}
                        </span>
                      </div>
                      <div className="cmd-list-desc" title={sk.description}>
                        {sk.description}
                      </div>
                    </div>
                    <div className="cmd-row-actions">
                      {sk.filePath && (
                        <button
                          type="button"
                          className="icon-mini-btn"
                          title={`查看源码: ${sk.filePath}`}
                          onClick={() => {
                            onOpenFile(sk.filePath!);
                            onClose();
                          }}
                        >
                          <Eye size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-mini-btn"
                        title={`调用 /${sk.name}`}
                        onClick={() => {
                          onInsertSkill(sk.name);
                          onClose();
                        }}
                      >
                        <Play size={12} />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {modal.kind === 'help' && (
            <div className="cmd-list">
              {modal.commands.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  className="cmd-list-row is-clickable"
                  onClick={() => {
                    onClose();
                    onRunCommand(c.name);
                  }}
                >
                  <div className="cmd-list-main">
                    <div className="cmd-list-name is-mono">/{c.name}</div>
                    <div className="cmd-list-desc">{c.description}</div>
                  </div>
                </button>
              ))}
              <div className="cmd-modal-note">
                当前环境还加载了 {modal.skillCount} 个 Droid 技能，输入 <code>/</code> 即可快速搜索调用。
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
