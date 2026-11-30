import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Square,
  Paperclip,
  X,
  FileCode2,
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
} from '../../../protocol/types';

interface Props {
  disabled: boolean;
  isBusy: boolean;
  settings: DroidSessionSettings;
  availableModels: DroidModelInfo[];
  activeEditor?: ActiveEditorInfo;
  attachments: AttachedContext[];
  queuedMessages: Array<{ id?: string; text: string }>;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  onPickFiles: () => void;
  onAttachActiveFile: () => void;
  onRemoveAttachment: (id: string) => void;
  onUpdateSettings: (patch: {
    modelId?: string;
    reasoningEffort?: string;
    autonomyLevel?: string;
  }) => void;
  inputRef: React.RefObject<HTMLTextAreaElement>;
}

const AUTONOMY_LABELS: Record<string, string> = {
  off: '只读模式',
  low: 'Auto (低)',
  medium: 'Auto (中)',
  high: 'Auto (高)',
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

export const Composer: React.FC<Props> = ({
  disabled,
  isBusy,
  settings,
  availableModels,
  activeEditor,
  attachments,
  queuedMessages,
  onSend,
  onInterrupt,
  onPickFiles,
  onAttachActiveFile,
  onRemoveAttachment,
  onUpdateSettings,
  inputRef,
}) => {
  const [text, setText] = useState('');
  const composingRef = useRef(false);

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

  const handleSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed);
    setText('');
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !composingRef.current) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };

  const alreadyAttachedActive =
    !!activeEditor &&
    attachments.some((a) => a.type === 'file' && a.filePath === activeEditor.filePath);

  return (
    <div className="composer-container">
      {queuedMessages.length > 0 && (
        <div className="queued-banner">
          已排队 {queuedMessages.length} 条后续指令，当前任务完成后自动执行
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
          <span key={att.id} className="context-chip" title={att.relativePath}>
            <FileCode2 size={11} />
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

      <div className="composer-box">
        <textarea
          ref={inputRef}
          className="composer-textarea"
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={isBusy ? '提出后续变更要求（将自动排队）...' : '向 Droid 下达任务，Enter 发送，Shift+Enter 换行...'}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        />

        <div className="composer-toolbar">
          <div className="composer-controls">
            <button
              type="button"
              className="toolbar-icon-btn"
              onClick={onPickFiles}
              title="附加工作区文件 (@)"
              disabled={disabled}
            >
              <Paperclip size={13} />
            </button>

            {visibleModels.length > 0 && (
              <label className="toolbar-select-wrap" title="切换模型">
                <Cpu size={11} />
                <select
                  className="toolbar-select"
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

            <label className="toolbar-select-wrap" title="自主权限等级">
              <Shield size={11} />
              <select
                className="toolbar-select"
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

            {reasoningOptions.length > 1 && (
              <label className="toolbar-select-wrap" title="推理等级">
                <Brain size={11} />
                <select
                  className="toolbar-select"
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
          </div>

          <div className="composer-submit">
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
              onClick={handleSubmit}
              disabled={disabled || !text.trim()}
              title="发送"
            >
              <ArrowUp size={14} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
