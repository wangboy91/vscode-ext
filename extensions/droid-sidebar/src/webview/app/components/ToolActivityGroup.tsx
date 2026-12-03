import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Terminal,
  FileText,
  FilePenLine,
  Search,
  Wrench,
  Loader2,
  AlertCircle,
  ExternalLink,
  GitCompare,
} from 'lucide-react';
import { TimelineItem } from '../../../protocol/types';

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;

interface Props {
  tools: ToolItem[];
  onOpenFile: (filePath: string) => void;
  onOpenDiff: (filePath: string) => void;
}

function getToolCategory(name: string): 'exec' | 'read' | 'edit' | 'search' | 'other' {
  const n = name.toLowerCase();
  if (n.includes('exec') || n.includes('shell') || n.includes('bash') || n.includes('command')) {
    return 'exec';
  }
  if (n.includes('read') || n.includes('view') || n.includes('cat')) {
    return 'read';
  }
  if (n.includes('edit') || n.includes('write') || n.includes('create') || n.includes('patch') || n.includes('apply')) {
    return 'edit';
  }
  if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('find') || n.includes('ls')) {
    return 'search';
  }
  return 'other';
}

function getToolIcon(name: string, status: ToolItem['status']) {
  if (status === 'running') {
    return <Loader2 size={13} className="spin tool-icon-running" />;
  }
  if (status === 'error') {
    return <AlertCircle size={13} className="tool-icon-error" />;
  }
  const cat = getToolCategory(name);
  switch (cat) {
    case 'exec':
      return <Terminal size={13} />;
    case 'read':
      return <FileText size={13} />;
    case 'edit':
      return <FilePenLine size={13} />;
    case 'search':
      return <Search size={13} />;
    default:
      return <Wrench size={13} />;
  }
}

function summarizeGroup(tools: ToolItem[]): string {
  const running = tools.find((t) => t.status === 'running');
  if (running) {
    return `正在运行: ${running.summary}`;
  }
  if (tools.length === 1) {
    return tools[0].summary;
  }

  let reads = 0;
  let execs = 0;
  let edits = 0;
  let searches = 0;
  let others = 0;

  for (const t of tools) {
    const cat = getToolCategory(t.name);
    if (cat === 'read') reads++;
    else if (cat === 'exec') execs++;
    else if (cat === 'edit') edits++;
    else if (cat === 'search') searches++;
    else others++;
  }

  const parts: string[] = [];
  if (reads > 0) parts.push(`已读取 ${reads} 个文件`);
  if (searches > 0) parts.push(`搜索了 ${searches} 次`);
  if (edits > 0) parts.push(`编辑了 ${edits} 个文件`);
  if (execs > 0) parts.push(`运行了 ${execs} 条命令`);
  if (others > 0) parts.push(`调用了 ${others} 个工具`);

  return parts.join(' · ');
}

export const ToolActivityGroup: React.FC<Props> = ({ tools, onOpenFile, onOpenDiff }) => {
  const hasRunning = tools.some((t) => t.status === 'running');
  const hasError = tools.some((t) => t.status === 'error');
  const [expanded, setExpanded] = useState(hasRunning);
  const userToggledRef = useRef(false);
  const prevRunningRef = useRef(hasRunning);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});

  useEffect(() => {
    // Auto-expand while tools are actively running; auto-collapse once finished
    if (hasRunning && !prevRunningRef.current && !userToggledRef.current) {
      setExpanded(true);
    } else if (!hasRunning && prevRunningRef.current && !userToggledRef.current) {
      setExpanded(false);
    }
    prevRunningRef.current = hasRunning;
  }, [hasRunning]);

  const headline = summarizeGroup(tools);

  const handleToggleGroup = () => {
    userToggledRef.current = true;
    setExpanded((v) => !v);
  };

  const toggleItem = (id: string) => {
    setExpandedItems((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className={`tool-group ${hasRunning ? 'is-running' : ''} ${hasError ? 'has-error' : ''}`}>
      <button
        type="button"
        className="tool-group-header"
        onClick={handleToggleGroup}
      >
        <span className="tool-group-icon">
          {hasRunning ? (
            <Loader2 size={13} className="spin" />
          ) : hasError ? (
            <AlertCircle size={13} className="tool-icon-error" />
          ) : (
            getToolIcon(tools[0].name, 'completed')
          )}
        </span>
        <span className="tool-group-title">{headline}</span>
        <span className="tool-group-chevron">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {expanded && (
        <div className="tool-group-list">
          {tools.map((tool) => {
            const isOpen = !!expandedItems[tool.id] || tools.length === 1;
            const cat = getToolCategory(tool.name);
            return (
              <div key={tool.id} className="tool-item">
                <div className="tool-item-row" onClick={() => toggleItem(tool.id)}>
                  <span className="tool-item-icon">{getToolIcon(tool.name, tool.status)}</span>
                  <span className="tool-item-name">{tool.name}</span>
                  <span className="tool-item-summary">{tool.summary}</span>
                  {tool.filePath && (
                    <span className="tool-item-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="icon-mini-btn"
                        title="在编辑器中打开"
                        onClick={() => onOpenFile(tool.filePath!)}
                      >
                        <ExternalLink size={12} />
                      </button>
                      {cat === 'edit' && (
                        <button
                          type="button"
                          className="icon-mini-btn"
                          title="查看 Git Diff"
                          onClick={() => onOpenDiff(tool.filePath!)}
                        >
                          <GitCompare size={12} />
                        </button>
                      )}
                    </span>
                  )}
                </div>

                {isOpen && (
                  <div className="tool-item-detail">
                    {Object.keys(tool.input || {}).length > 0 && (
                      <pre className="tool-pre">
                        {typeof tool.input.command === 'string'
                          ? `$ ${tool.input.command}`
                          : JSON.stringify(tool.input, null, 2)}
                      </pre>
                    )}
                    {tool.output && (
                      <pre className={`tool-pre tool-output ${tool.status === 'error' ? 'is-error' : ''}`}>
                        {tool.output}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
