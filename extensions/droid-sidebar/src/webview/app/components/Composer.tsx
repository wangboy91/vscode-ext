import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Square,
  Zap,
  Paperclip,
  ImagePlus,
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
  ImageAttachment,
} from '../../../protocol/types';

interface Props {
  disabled: boolean;
  isBusy: boolean;
  settings: DroidSessionSettings;
  availableModels: DroidModelInfo[];
  activeEditor?: ActiveEditorInfo;
  attachments: AttachedContext[];
  images: ImageAttachment[];
  queuedMessages: Array<{ id?: string; text: string }>;
  onSend: (text: string) => void;
  onSteer: (text: string) => void;
  onPromoteQueued: (text: string) => void;
  onInterrupt: () => void;
  onPickFiles: () => void;
  onPickImages: () => void;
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

export const Composer: React.FC<Props> = ({
  disabled,
  isBusy,
  settings,
  availableModels,
  activeEditor,
  attachments,
  images,
  queuedMessages,
  onSend,
  onSteer,
  onPromoteQueued,
  onInterrupt,
  onPickFiles,
  onPickImages,
  onAddImages,
  onRemoveImage,
  onAttachActiveFile,
  onRemoveAttachment,
  onUpdateSettings,
  inputRef,
}) => {
  const [text, setText] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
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

  const canSend = !disabled && (text.trim().length > 0 || images.length > 0);

  const handleSubmit = (steerNow = false) => {
    if (!canSend) return;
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
    setText(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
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

  return (
    <div className="composer-container">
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
              ? '输入后续指令：Enter 排队等待，Ctrl+Enter 立即插队执行...'
              : '向 Droid 下达任务，支持 Ctrl+V 粘贴截图，Enter 发送...'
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
          <div className="composer-controls">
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
  );
};
