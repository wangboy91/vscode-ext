import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Square,
  Zap,
  Paperclip,
  ImagePlus,
  Terminal,
  Eye,
  X,
  FileCode2,
  MessageSquare,
  Cpu,
  Shield,
  Brain,
  Laptop,
} from 'lucide-react';
import {
  ActiveEditorInfo,
  AttachedContext,
  DroidModelInfo,
  DroidSessionSettings,
  FileSearchResultItem,
  ImageAttachment,
  SessionSummary,
  SlashCommandItem,
} from '../../../protocol/types';

interface Props {
  disabled: boolean;
  isBusy: boolean;
  settings: DroidSessionSettings;
  availableModels: DroidModelInfo[];
  activeEditor?: ActiveEditorInfo;
  attachments: AttachedContext[];
  images: ImageAttachment[];
  sessions: SessionSummary[];
  activeSessionId?: string;
  fileSearchResults: FileSearchResultItem[];
  slashCommands: SlashCommandItem[];
  queuedMessages: Array<{ id?: string; text: string }>;
  onSend: (text: string) => void;
  onSteer: (text: string) => void;
  onRunSlashCommand: (name: string, args?: string) => void;
  onRefreshSlashCommands: () => void;
  onOpenFile: (filePath: string) => void;
  onPromoteQueued: (text: string) => void;
  onInterrupt: () => void;
  onPickFiles: () => void;
  onPickImages: () => void;
  onSearchFiles: (query: string) => void;
  onRefreshSessions: () => void;
  onAttachContext: (att: AttachedContext) => void;
  onAddImages: (images: ImageAttachment[]) => void;
  onRemoveImage: (id: string) => void;
  onAttachActiveFile: () => void;
  onRemoveAttachment: (id: string) => void;
  onUpdateSettings: (patch: {
    modelId?: string;
    reasoningEffort?: string;
    autonomyLevel?: string;
  }) => void;
  inputRef: React.RefObject<HTMLTextAreaElement>;
}

type MentionCandidate =
  | { kind: 'session'; id: string; title: string; updatedAt: number }
  | { kind: 'file'; id: string; label: string; relativePath: string; filePath: string };

const AUTONOMY_LABELS: Record<string, string> = {
  off: '手动审批 · 每次询问',
  low: 'Auto (低) · 仅自动改文件',
  medium: 'Auto (中) · 常规命令自动',
  high: 'Auto (高) · 允许所有命令',
};

const REASONING_LABELS: Record<string, string> = {
  none: '无推理',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
};

function formatRelativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ts).toLocaleDateString();
}

function readFileAsImageAttachment(file: File): Promise<ImageAttachment | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const match = result.match(/^data:([^;]+);base64,(.+)$/);
      if (!match) {
        resolve(null);
        return;
      }
      resolve({
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || 'pasted-image.png',
        mediaType: match[1] || file.type || 'image/png',
        data: match[2],
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function detectMention(value: string, caret: number): { start: number; query: string } | null {
  const before = value.slice(0, caret);
  const match = before.match(/(^|\s)@([^\s@]*)$/);
  if (!match) return null;
  const atIndex = before.lastIndexOf('@');
  if (atIndex < 0) return null;
  return { start: atIndex, query: match[2] || '' };
}

function detectSlashCommand(value: string, caret: number): { query: string } | null {
  const before = value.slice(0, caret);
  // Trigger only when input starts with '/' and caret is still in the command token (no space yet)
  const match = before.match(/^\/([^\s/]*)$/);
  if (!match) return null;
  return { query: match[1] || '' };
}

const SLASH_GROUP_LABELS: Record<SlashCommandItem['group'], string> = {
  builtin: '内置命令 & 配置',
  command: '自定义命令',
  custom_skill: '个人 / 项目技能',
  builtin_skill: 'Droid 内置技能',
};

export const Composer: React.FC<Props> = ({
  disabled,
  isBusy,
  settings,
  availableModels,
  activeEditor,
  attachments,
  images,
  sessions,
  activeSessionId,
  fileSearchResults,
  slashCommands,
  queuedMessages,
  onSend,
  onSteer,
  onRunSlashCommand,
  onRefreshSlashCommands,
  onOpenFile,
  onPromoteQueued,
  onInterrupt,
  onPickFiles,
  onPickImages,
  onSearchFiles,
  onRefreshSessions,
  onAttachContext,
  onAddImages,
  onRemoveImage,
  onAttachActiveFile,
  onRemoveAttachment,
  onUpdateSettings,
  inputRef,
}) => {
  const [text, setText] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [slash, setSlash] = useState<{ query: string } | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const composingRef = useRef(false);
  const searchTimerRef = useRef<number | null>(null);

  const visibleModels = useMemo(() => {
    return availableModels.filter((m) => !m.deprecated || m.modelId === settings.modelId);
  }, [availableModels, settings.modelId]);

  const currentModel = useMemo(() => {
    return visibleModels.find(
      (m) => m.modelId === settings.modelId || m.id === settings.modelId
    );
  }, [visibleModels, settings.modelId]);

  const reasoningOptions = currentModel?.supportedReasoningEfforts || ['low', 'medium', 'high'];
  const autonomyOptions = settings.availableAutonomyLevels || ['off', 'low', 'medium', 'high'];

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mention) return [];
    const q = mention.query.trim().toLowerCase();

    const sessionMatches: MentionCandidate[] = sessions
      .filter((s) => s.id !== activeSessionId)
      .filter((s) => !q || (s.title || '').toLowerCase().includes(q))
      .slice(0, 6)
      .map((s) => ({
        kind: 'session',
        id: `session:${s.id}`,
        title: s.title || '未命名会话',
        updatedAt: s.updatedAt,
      }));

    const fileMatches: MentionCandidate[] = fileSearchResults
      .slice(0, 8)
      .map((f) => ({
        kind: 'file',
        id: `file:${f.filePath}`,
        label: f.label,
        relativePath: f.relativePath,
        filePath: f.filePath,
      }));

    return [...sessionMatches, ...fileMatches];
  }, [mention, sessions, activeSessionId, fileSearchResults]);

  const slashCandidates = useMemo<SlashCommandItem[]>(() => {
    if (!slash) return [];
    const q = slash.query.trim().toLowerCase();
    if (!q) {
      return slashCommands.slice(0, 40);
    }

    // Rank name matches strictly ahead of description matches (like Droid CLI)
    const scored: Array<{ cmd: SlashCommandItem; score: number }> = [];
    for (const cmd of slashCommands) {
      const name = cmd.name.toLowerCase();
      const desc = cmd.description.toLowerCase();
      if (name === q) {
        scored.push({ cmd, score: 0 });
      } else if (name.startsWith(q)) {
        scored.push({ cmd, score: 1 });
      } else if (name.includes(q)) {
        scored.push({ cmd, score: 2 });
      } else if (q.length >= 3 && desc.includes(q)) {
        scored.push({ cmd, score: 3 });
      }
    }

    return scored
      .sort((a, b) => a.score - b.score || a.cmd.name.localeCompare(b.cmd.name))
      .map((s) => s.cmd)
      .slice(0, 30);
  }, [slash, slashCommands]);

  useEffect(() => {
    setMentionIdx(0);
  }, [mention?.query, mentionCandidates.length]);

  useEffect(() => {
    setSlashIdx(0);
  }, [slash?.query, slashCandidates.length]);

  useEffect(() => {
    if (!mention) return;
    if (searchTimerRef.current) {
      window.clearTimeout(searchTimerRef.current);
    }
    searchTimerRef.current = window.setTimeout(() => {
      onSearchFiles(mention.query);
    }, 100);
    return () => {
      if (searchTimerRef.current) {
        window.clearTimeout(searchTimerRef.current);
      }
    };
  }, [mention?.query, onSearchFiles]);

  const canSend = !disabled && (text.trim().length > 0 || images.length > 0);

  const selectMentionCandidate = (cand: MentionCandidate) => {
    if (!mention) return;
    const caret = inputRef.current?.selectionStart ?? text.length;
    const before = text.slice(0, mention.start);
    const after = text.slice(caret);
    const nextText = `${before}${after}`.replace(/^\s+/, before ? before : '');
    setText(nextText);
    setMention(null);

    if (cand.kind === 'session') {
      const sessionId = cand.id.replace(/^session:/, '');
      onAttachContext({
        id: cand.id,
        type: 'session',
        label: cand.title,
        sessionId,
        filePath: '',
        relativePath: `会话: ${cand.title}`,
      });
    } else {
      onAttachContext({
        id: cand.id,
        type: 'file',
        label: cand.label,
        filePath: cand.filePath,
        relativePath: cand.relativePath,
      });
    }

    setTimeout(() => inputRef.current?.focus(), 20);
  };

  const selectSlashCandidate = (cmd: SlashCommandItem) => {
    setSlash(null);
    if (cmd.action === 'run') {
      setText('');
      if (inputRef.current) {
        inputRef.current.style.height = 'auto';
      }
      onRunSlashCommand(cmd.name);
    } else {
      const filled = `/${cmd.name} `;
      setText(filled);
      setTimeout(() => {
        if (inputRef.current) {
          inputRef.current.focus();
          inputRef.current.setSelectionRange(filled.length, filled.length);
        }
      }, 20);
    }
  };

  const handleSubmit = (steerNow = false) => {
    if (!canSend) return;
    setMention(null);
    setSlash(null);
    if (steerNow && isBusy) {
      onSteer(text.trim());
    } else {
      onSend(text.trim());
    }
    setText('');
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash && slashCandidates.length > 0 && !composingRef.current) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashCandidates.length) % slashCandidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const picked = slashCandidates[slashIdx] || slashCandidates[0];
        if (picked) selectSlashCandidate(picked);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlash(null);
        return;
      }
    } else if (slash && e.key === 'Escape') {
      e.preventDefault();
      setSlash(null);
      return;
    }

    if (mention && mentionCandidates.length > 0 && !composingRef.current) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const picked = mentionCandidates[mentionIdx] || mentionCandidates[0];
        if (picked) selectMentionCandidate(picked);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMention(null);
        return;
      }
    } else if (mention && e.key === 'Escape') {
      e.preventDefault();
      setMention(null);
      return;
    }

    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && isBusy && !composingRef.current) {
      e.preventDefault();
      handleSubmit(true);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !composingRef.current) {
      e.preventDefault();
      handleSubmit(false);
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setText(val);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;

    const caret = el.selectionStart ?? val.length;
    const detectedSlash = detectSlashCommand(val, caret);
    if (detectedSlash) {
      if (!slash) {
        onRefreshSlashCommands();
      }
      setSlash(detectedSlash);
      setMention(null);
      return;
    }
    setSlash(null);

    const detected = detectMention(val, caret);
    if (detected && !mention) {
      onRefreshSessions();
    }
    setMention(detected);
  };

  const processImageFiles = async (files: File[]) => {
    const imgFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imgFiles.length === 0) return;
    const loaded = await Promise.all(imgFiles.map(readFileAsImageAttachment));
    const valid = loaded.filter((x): x is ImageAttachment => x !== null);
    if (valid.length > 0) {
      onAddImages(valid);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void processImageFiles(imageFiles);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      setIsDragOver(true);
    }
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) {
      void processImageFiles(files);
    }
  };

  const alreadyAttachedActive =
    !!activeEditor &&
    attachments.some((a) => a.type === 'file' && a.filePath === activeEditor.filePath);

  const sessionCandidates = mentionCandidates.filter((c) => c.kind === 'session');
  const fileCandidates = mentionCandidates.filter((c) => c.kind === 'file');

  const slashGroupOrder: SlashCommandItem['group'][] = [
    'builtin',
    'command',
    'custom_skill',
    'builtin_skill',
  ];

  const handleTriggerSlashButton = () => {
    if (disabled) return;
    onRefreshSlashCommands();
    if (!text.startsWith('/')) {
      setText('/');
    }
    setSlash({ query: text.startsWith('/') ? text.slice(1).split(/\s/)[0] : '' });
    setMention(null);
    setTimeout(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        const len = inputRef.current.value.length;
        inputRef.current.setSelectionRange(len, len);
      }
    }, 20);
  };

  return (
    <div className="composer-container">
      {slash && (
        <div className="mention-popover slash-popover">
          {slashCandidates.length === 0 ? (
            <div className="mention-empty">没有匹配的 / 命令或技能</div>
          ) : (
            slashGroupOrder.map((grp) => {
              const items = slashCandidates.filter((c) => c.group === grp);
              if (items.length === 0) return null;
              return (
                <div key={grp} className="mention-section">
                  <div className="mention-section-title">{SLASH_GROUP_LABELS[grp]}</div>
                  {items.map((cmd) => {
                    const globalIdx = slashCandidates.indexOf(cmd);
                    return (
                      <div
                        key={cmd.name}
                        className={`mention-row slash-row ${globalIdx === slashIdx ? 'is-active' : ''}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          selectSlashCandidate(cmd);
                        }}
                      >
                        <span className="slash-cmd-name">/{cmd.name}</span>
                        <span className="slash-cmd-desc" title={cmd.description}>
                          {cmd.description}
                        </span>
                        {cmd.filePath && (
                          <button
                            type="button"
                            className="slash-view-btn"
                            title={`查看源码: ${cmd.filePath}`}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              setSlash(null);
                              onOpenFile(cmd.filePath!);
                            }}
                          >
                            <Eye size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
      )}

      {mention && (
        <div className="mention-popover">
          {mentionCandidates.length === 0 ? (
            <div className="mention-empty">输入关键词以筛选历史会话或工作区文件...</div>
          ) : (
            <>
              {sessionCandidates.length > 0 && (
                <div className="mention-section">
                  <div className="mention-section-title">历史会话（带入上下文）</div>
                  {sessionCandidates.map((cand) => {
                    if (cand.kind !== 'session') return null;
                    const globalIdx = mentionCandidates.indexOf(cand);
                    return (
                      <button
                        key={cand.id}
                        type="button"
                        className={`mention-row ${globalIdx === mentionIdx ? 'is-active' : ''}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          selectMentionCandidate(cand);
                        }}
                      >
                        <MessageSquare size={12} className="mention-row-icon" />
                        <span className="mention-row-label">{cand.title}</span>
                        <span className="mention-row-meta">{formatRelativeTime(cand.updatedAt)}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {fileCandidates.length > 0 && (
                <div className="mention-section">
                  <div className="mention-section-title">工作区文件</div>
                  {fileCandidates.map((cand) => {
                    if (cand.kind !== 'file') return null;
                    const globalIdx = mentionCandidates.indexOf(cand);
                    return (
                      <button
                        key={cand.id}
                        type="button"
                        className={`mention-row ${globalIdx === mentionIdx ? 'is-active' : ''}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          selectMentionCandidate(cand);
                        }}
                      >
                        <FileCode2 size={12} className="mention-row-icon" />
                        <span className="mention-row-label">{cand.label}</span>
                        <span className="mention-row-meta">{cand.relativePath}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {queuedMessages.length > 0 && (
        <div className="queued-banner">
          <div className="queued-header">
            <span>已排队 {queuedMessages.length} 条后续指令（当前任务完成后自动执行）</span>
          </div>
          <div className="queued-items">
            {queuedMessages.map((q, idx) => (
              <div key={q.id || idx} className="queued-item-row">
                <span className="queued-item-text" title={q.text}>
                  {q.text || '(排队消息)'}
                </span>
                {idx === 0 && isBusy && (
                  <button
                    type="button"
                    className="queued-steer-btn"
                    onClick={() => onPromoteQueued(q.text)}
                    title="打断当前任务并立即执行此条指令"
                  >
                    <Zap size={11} />
                    <span>立即插队</span>
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="composer-context-bar">
        <span className="local-mode-tag">
          <Laptop size={12} />
          <span>本地模式</span>
        </span>

        {activeEditor && !alreadyAttachedActive && (
          <button
            type="button"
            className="context-suggest-chip"
            onClick={onAttachActiveFile}
            title={`附加当前文件: ${activeEditor.relativePath}`}
          >
            <FileCode2 size={11} />
            <span>+ {activeEditor.fileName}</span>
          </button>
        )}

        {attachments.map((att) => (
          <span
            key={att.id}
            className={`context-chip ${att.type === 'session' ? 'is-session-chip' : ''}`}
            title={att.relativePath}
          >
            {att.type === 'session' ? <MessageSquare size={11} /> : <FileCode2 size={11} />}
            <span className="context-chip-label">{att.label}</span>
            <button
              type="button"
              className="context-chip-remove"
              onClick={() => onRemoveAttachment(att.id)}
            >
              <X size={11} />
            </button>
          </span>
        ))}
      </div>

      <div
        className={`composer-box ${isDragOver ? 'is-drag-over' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {images.length > 0 && (
          <div className="composer-images">
            {images.map((img) => (
              <div key={img.id} className="composer-image-thumb" title={img.name}>
                <img
                  src={`data:${img.mediaType};base64,${img.data}`}
                  alt={img.name}
                />
                <button
                  type="button"
                  className="composer-image-remove"
                  onClick={() => onRemoveImage(img.id)}
                  title="移除图片"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={inputRef}
          className="composer-textarea"
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={
            isBusy
              ? '输入后续指令：Enter 排队，Ctrl+Enter 插队，/ 唤起命令，@ 引用会话/文件...'
              : '向 Droid 下达任务，输入 / 唤起命令，@ 引用会话/文件，Ctrl+V 粘贴截图...'
          }
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        />

        <div className="composer-toolbar">
          <div className="composer-controls-left">
            <button
              type="button"
              className="toolbar-icon-btn"
              onClick={handleTriggerSlashButton}
              title="唤起 / 命令与技能菜单"
              disabled={disabled}
            >
              <Terminal size={13} />
            </button>

            <button
              type="button"
              className="toolbar-icon-btn"
              onClick={onPickFiles}
              title="附加工作区文件"
              disabled={disabled}
            >
              <Paperclip size={13} />
            </button>

            <button
              type="button"
              className="toolbar-icon-btn"
              onClick={onPickImages}
              title="添加图片（也支持 Ctrl+V 粘贴或拖入）"
              disabled={disabled}
            >
              <ImagePlus size={13} />
            </button>

            <label className="toolbar-select-wrap autonomy-select-wrap" title="自主权限 / 审批模式">
              <Shield size={11} />
              <select
                className="toolbar-select autonomy-select"
                value={settings.autonomyLevel || 'high'}
                disabled={disabled}
                onChange={(e) => onUpdateSettings({ autonomyLevel: e.target.value })}
              >
                {autonomyOptions.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {AUTONOMY_LABELS[lvl] || lvl}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="composer-controls-right">
            {visibleModels.length > 0 && (
              <label className="toolbar-select-wrap model-select-wrap" title="切换模型">
                <Cpu size={11} />
                <select
                  className="toolbar-select model-select"
                  value={settings.modelId || ''}
                  disabled={disabled}
                  onChange={(e) => onUpdateSettings({ modelId: e.target.value })}
                >
                  {visibleModels.map((m) => (
                    <option key={m.id} value={m.modelId}>
                      {m.shortDisplayName || m.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {reasoningOptions.length > 1 && (
              <label className="toolbar-select-wrap reasoning-select-wrap" title="思考深度 / 推理等级">
                <Brain size={11} />
                <select
                  className="toolbar-select reasoning-select"
                  value={settings.reasoningEffort || currentModel?.defaultReasoningEffort || 'high'}
                  disabled={disabled}
                  onChange={(e) => onUpdateSettings({ reasoningEffort: e.target.value })}
                >
                  {reasoningOptions.map((r) => (
                    <option key={r} value={r}>
                      {REASONING_LABELS[r] || r}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="composer-submit">
              {isBusy && canSend && (
                <button
                  type="button"
                  className="steer-btn"
                  onClick={() => handleSubmit(true)}
                  title="打断当前任务并立即插队执行 (Ctrl+Enter)"
                >
                  <Zap size={12} />
                  <span>插队</span>
                </button>
              )}
              {isBusy && (
                <button
                  type="button"
                  className="stop-btn"
                  onClick={onInterrupt}
                  title="停止当前执行"
                >
                  <Square size={11} fill="currentColor" />
                </button>
              )}
              <button
                type="button"
                className="send-btn"
                onClick={() => handleSubmit(false)}
                disabled={!canSend}
                title={isBusy ? '加入队列等待当前任务完成 (Enter)' : '发送 (Enter)'}
              >
                <ArrowUp size={14} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
