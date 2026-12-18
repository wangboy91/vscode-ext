import React, { useEffect, useRef, useState } from 'react';
import { Loader2, AlertCircle, RotateCw } from 'lucide-react';
import {
  AttachedContext,
  CommandModalData,
  ExtensionToWebviewMessage,
  FileSearchResultItem,
  ImageAttachment,
  WebviewStateSnapshot,
} from '../../protocol/types';
import { getVsCodeApi } from './vscodeApi';
import { Header } from './components/Header';
import { HistoryPopover } from './components/HistoryPopover';
import { MessageList } from './components/MessageList';
import { Composer } from './components/Composer';
import { CommandModal } from './components/CommandModal';

const INITIAL_STATE: WebviewStateSnapshot = {
  connectionState: 'connecting',
  sessionTitle: '新会话',
  cwd: '',
  workingState: 'idle',
  settings: {},
  availableModels: [],
  queuedMessages: [],
  items: [],
  pendingPermissions: [],
  pendingAskUsers: [],
  slashCommands: [],
  sessions: [],
};

export const App: React.FC = () => {
  const vscode = getVsCodeApi();
  const [state, setState] = useState<WebviewStateSnapshot>(INITIAL_STATE);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [attachments, setAttachments] = useState<AttachedContext[]>([]);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [fileSearchResults, setFileSearchResults] = useState<FileSearchResultItem[]>([]);
  const [modal, setModal] = useState<CommandModalData | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'state') {
        setState(msg.payload);
      } else if (msg.type === 'attachContext') {
        setAttachments((prev) => {
          if (prev.some((a) => a.id === msg.payload.id)) {
            return prev;
          }
          return [...prev, msg.payload];
        });
        inputRef.current?.focus();
      } else if (msg.type === 'attachImages') {
        setImages((prev) => [...prev, ...msg.payload]);
        inputRef.current?.focus();
      } else if (msg.type === 'fileSearchResults') {
        setFileSearchResults(msg.files);
      } else if (msg.type === 'showModal') {
        setModal(msg.payload);
      } else if (msg.type === 'openHistory') {
        setHistoryOpen(true);
        vscode.postMessage({ type: 'refreshSessions' });
      } else if (msg.type === 'focusInput') {
        setHistoryOpen(false);
        setTimeout(() => inputRef.current?.focus(), 50);
      }
    };

    window.addEventListener('message', handler);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', handler);
  }, [vscode]);

  const isBusy =
    state.workingState !== '' &&
    state.workingState !== 'idle' &&
    state.connectionState === 'ready';

  const handleSend = (text: string) => {
    vscode.postMessage({
      type: 'sendMessage',
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      images: images.length > 0 ? images : undefined,
    });
    setAttachments([]);
    setImages([]);
    setHistoryOpen(false);
  };

  const handleSteer = (text: string) => {
    vscode.postMessage({
      type: 'steerMessage',
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      images: images.length > 0 ? images : undefined,
    });
    setAttachments([]);
    setImages([]);
    setHistoryOpen(false);
  };

  const handleToggleHistory = () => {
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next) {
        vscode.postMessage({ type: 'refreshSessions' });
      }
      return next;
    });
  };

  const handleAttachActiveFile = () => {
    if (!state.activeEditor) return;
    const ed = state.activeEditor;
    const att: AttachedContext = {
      id: `file:${ed.filePath}`,
      type: 'file',
      label: ed.fileName,
      filePath: ed.filePath,
      relativePath: ed.relativePath,
    };
    setAttachments((prev) =>
      prev.some((a) => a.id === att.id) ? prev : [...prev, att]
    );
  };

  return (
    <div className="droid-root">
      <div className="droid-header-anchor">
        <Header
          title={state.sessionTitle}
          historyOpen={historyOpen}
          connectionState={state.connectionState}
          mcpSummary={state.mcpSummary}
          tokenUsage={state.tokenUsage}
          onToggleHistory={handleToggleHistory}
          onOpenSettings={() => vscode.postMessage({ type: 'openSettings' })}
          onNewSession={() => {
            setHistoryOpen(false);
            setAttachments([]);
            vscode.postMessage({ type: 'newSession' });
          }}
          onRestart={() => vscode.postMessage({ type: 'restart' })}
        />

        <HistoryPopover
          open={historyOpen}
          sessions={state.sessions}
          activeSessionId={state.sessionId}
          onSelect={(sessionId) => {
            setHistoryOpen(false);
            vscode.postMessage({ type: 'loadSession', sessionId });
          }}
          onDelete={(sessionId) =>
            vscode.postMessage({ type: 'deleteSession', sessionId })
          }
          onClose={() => setHistoryOpen(false)}
        />
      </div>

      {state.connectionState === 'error' && (
        <div className="error-banner">
          <AlertCircle size={14} />
          <span className="error-banner-text">
            {state.errorMessage || '连接 Droid 失败'}
          </span>
          <button
            type="button"
            className="retry-btn"
            onClick={() => vscode.postMessage({ type: 'openSettings' })}
          >
            <span>设置路径</span>
          </button>
          <button
            type="button"
            className="retry-btn"
            onClick={() => vscode.postMessage({ type: 'restart' })}
          >
            <RotateCw size={12} />
            <span>重试</span>
          </button>
        </div>
      )}

      {state.connectionState === 'connecting' && state.items.length === 0 ? (
        <div className="connecting-state">
          <Loader2 size={18} className="spin" />
          <span>正在连接本地 Droid CLI...</span>
        </div>
      ) : (
        <main className="droid-main">
          <MessageList
            items={state.items}
            workingState={state.workingState}
            pendingPermissions={state.pendingPermissions}
            pendingAskUsers={state.pendingAskUsers || []}
            onOpenFile={(filePath, line) =>
              vscode.postMessage({ type: 'openFile', filePath, line })
            }
            onOpenDiff={(filePath) =>
              vscode.postMessage({ type: 'openDiff', filePath })
            }
            onRespondPermission={(rpcId, selectedOption) =>
              vscode.postMessage({ type: 'respondPermission', rpcId, selectedOption })
            }
            onRespondAskUser={(rpcId, cancelled, answers) =>
              vscode.postMessage({ type: 'respondAskUser', rpcId, cancelled, answers })
            }
            onQuickPrompt={handleSend}
          />
        </main>
      )}

      <Composer
        disabled={state.connectionState !== 'ready'}
        isBusy={isBusy}
        settings={state.settings}
        availableModels={state.availableModels}
        activeEditor={state.activeEditor}
        attachments={attachments}
        images={images}
        sessions={state.sessions}
        activeSessionId={state.sessionId}
        fileSearchResults={fileSearchResults}
        slashCommands={state.slashCommands || []}
        queuedMessages={state.queuedMessages}
        onSend={handleSend}
        onSteer={handleSteer}
        onRunSlashCommand={(name, args) =>
          vscode.postMessage({ type: 'runSlashCommand', name, args })
        }
        onRefreshSlashCommands={() =>
          vscode.postMessage({ type: 'refreshSlashCommands' })
        }
        onOpenFile={(filePath) =>
          vscode.postMessage({ type: 'openFile', filePath })
        }
        onPromoteQueued={(text) =>
          vscode.postMessage({ type: 'promoteQueued', text })
        }
        onInterrupt={() => vscode.postMessage({ type: 'interrupt' })}
        onPickFiles={() => vscode.postMessage({ type: 'pickFiles' })}
        onPickImages={() => vscode.postMessage({ type: 'pickImages' })}
        onSearchFiles={(query) =>
          vscode.postMessage({ type: 'searchFiles', query })
        }
        onRefreshSessions={() => vscode.postMessage({ type: 'refreshSessions' })}
        onAttachContext={(att) =>
          setAttachments((prev) =>
            prev.some((a) => a.id === att.id) ? prev : [...prev, att]
          )
        }
        onAddImages={(added) => setImages((prev) => [...prev, ...added])}
        onRemoveImage={(id) =>
          setImages((prev) => prev.filter((img) => img.id !== id))
        }
        onAttachActiveFile={handleAttachActiveFile}
        onRemoveAttachment={(id) =>
          setAttachments((prev) => prev.filter((a) => a.id !== id))
        }
        onUpdateSettings={(patch) =>
          vscode.postMessage({ type: 'updateSettings', patch })
        }
        inputRef={inputRef}
      />

      <CommandModal
        modal={modal}
        onClose={() => setModal(null)}
        onOpenFile={(filePath) => vscode.postMessage({ type: 'openFile', filePath })}
        onSelectModel={(modelId) =>
          vscode.postMessage({ type: 'updateSettings', patch: { modelId } })
        }
        onRunCommand={(name) =>
          vscode.postMessage({ type: 'runSlashCommand', name })
        }
        onInsertSkill={(skillName) => {
          vscode.postMessage({ type: 'sendMessage', text: `/${skillName}` });
        }}
        onOpenTerminal={(initialCommand) =>
          vscode.postMessage({ type: 'openDroidTerminal', initialCommand })
        }
        onOpenUrl={(url) => vscode.postMessage({ type: 'openExternalUrl', url })}
      />
    </div>
  );
};
