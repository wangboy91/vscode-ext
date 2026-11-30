import React, { useEffect, useMemo, useRef } from 'react';
import { Minimize2, Info, AlertTriangle, Loader2, Sparkles } from 'lucide-react';
import { PermissionRequestItem, TimelineItem } from '../../../protocol/types';
import { MarkdownContent } from './MarkdownContent';
import { ToolActivityGroup } from './ToolActivityGroup';
import { PermissionCard } from './PermissionCard';

interface Props {
  items: TimelineItem[];
  workingState: string;
  pendingPermissions: PermissionRequestItem[];
  onOpenFile: (filePath: string, line?: number) => void;
  onOpenDiff: (filePath: string) => void;
  onRespondPermission: (rpcId: string, selectedOption: string) => void;
  onQuickPrompt: (prompt: string) => void;
}

type RenderBlock =
  | { type: 'single'; item: Exclude<TimelineItem, { kind: 'tool' }> }
  | { type: 'tools'; key: string; tools: Array<Extract<TimelineItem, { kind: 'tool' }>> };

function getWorkingLabel(state: string): string | null {
  switch (state) {
    case 'thinking':
      return '正在思考...';
    case 'executing_tool':
      return '正在执行工具...';
    case 'waiting_for_tool_confirmation':
      return '等待你的权限批准...';
    case 'streaming_assistant_message':
      return '正在生成回复...';
    case 'compacting':
      return '正在压缩上下文...';
    case 'idle':
    case '':
      return null;
    default:
      return `处理中 (${state})...`;
  }
}

export const MessageList: React.FC<Props> = ({
  items,
  workingState,
  pendingPermissions,
  onOpenFile,
  onOpenDiff,
  onRespondPermission,
  onQuickPrompt,
}) => {
  const bottomRef = useRef<HTMLDivElement>(null);

  const blocks = useMemo<RenderBlock[]>(() => {
    // Filter out outer 'Script' wrappers when inner repl tools exist for the same outerToolUseId
    const innerOuterIds = new Set<string>();
    for (const item of items) {
      if (item.kind === 'tool' && item.outerToolUseId) {
        innerOuterIds.add(item.outerToolUseId);
      }
    }

    const visibleItems = items.filter((item) => {
      if (item.kind === 'tool' && item.name === 'Script' && innerOuterIds.has(item.id)) {
        return false;
      }
      return true;
    });

    const grouped: RenderBlock[] = [];
    for (const item of visibleItems) {
      if (item.kind === 'tool') {
        const last = grouped[grouped.length - 1];
        if (last && last.type === 'tools') {
          last.tools.push(item);
        } else {
          grouped.push({ type: 'tools', key: item.id, tools: [item] });
        }
      } else {
        grouped.push({ type: 'single', item });
      }
    }
    return grouped;
  }, [items]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [blocks.length, workingState, pendingPermissions.length]);

  const workingLabel = getWorkingLabel(workingState);

  if (blocks.length === 0 && pendingPermissions.length === 0) {
    return (
      <div className="welcome-empty">
        <div className="welcome-badge">
          <Sparkles size={18} />
        </div>
        <h3>Droid Sidebar</h3>
        <p>直接在侧边栏与 Factory Droid 对话，支持流式工具轨迹、文件联动与多会话恢复。</p>
        <div className="quick-prompts">
          <button
            type="button"
            className="quick-prompt-btn"
            onClick={() => onQuickPrompt('先梳理一下当前项目的目录结构和核心入口文件')}
          >
            梳理当前项目结构
          </button>
          <button
            type="button"
            className="quick-prompt-btn"
            onClick={() => onQuickPrompt('检查当前 git diff 中有哪些未提交改动，并帮我做一次代码审查')}
          >
            审查当前 Git 改动
          </button>
          <button
            type="button"
            className="quick-prompt-btn"
            onClick={() => onQuickPrompt('帮我查找并修复当前工作区中的潜在 Bug 或类型错误')}
          >
            排查潜在问题
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="message-list">
      {blocks.map((block) => {
        if (block.type === 'tools') {
          return (
            <ToolActivityGroup
              key={block.key}
              tools={block.tools}
              onOpenFile={onOpenFile}
              onOpenDiff={onOpenDiff}
            />
          );
        }

        const { item } = block;
        if (item.kind === 'user') {
          return (
            <div key={item.id} className="msg-user-row">
              <div className="msg-user-bubble">
                {item.images && item.images.length > 0 && (
                  <div className="msg-user-images">
                    {item.images.map((img) => (
                      <img
                        key={img.id}
                        className="msg-user-image"
                        src={`data:${img.mediaType};base64,${img.data}`}
                        alt={img.name}
                      />
                    ))}
                  </div>
                )}
                {item.text && <div>{item.text}</div>}
              </div>
            </div>
          );
        }

        if (item.kind === 'assistant') {
          return (
            <div key={item.id} className="msg-assistant-row">
              <MarkdownContent
                text={item.text}
                isStreaming={item.isStreaming}
                onOpenFile={onOpenFile}
              />
            </div>
          );
        }

        if (item.kind === 'notice') {
          return (
            <div key={item.id} className={`msg-notice tone-${item.tone}`}>
              {item.tone === 'compaction' ? (
                <Minimize2 size={13} />
              ) : item.tone === 'error' || item.tone === 'warning' ? (
                <AlertTriangle size={13} />
              ) : (
                <Info size={13} />
              )}
              <span>{item.text}</span>
            </div>
          );
        }

        return null;
      })}

      {pendingPermissions.map((req) => (
        <PermissionCard
          key={req.rpcId}
          request={req}
          onRespond={onRespondPermission}
        />
      ))}

      {workingLabel && (
        <div className="working-status-row">
          <Loader2 size={13} className="spin" />
          <span>{workingLabel}</span>
        </div>
      )}

      <div ref={bottomRef} />
    </div>
  );
};
