import React, { useMemo, useState } from 'react';
import { marked } from 'marked';
import { Check, Copy } from 'lucide-react';

marked.setOptions({
  breaks: true,
  gfm: true,
});

interface Props {
  text: string;
  isStreaming?: boolean;
  onOpenFile: (filePath: string, line?: number) => void;
}

export const MarkdownContent: React.FC<Props> = ({ text, isStreaming, onOpenFile }) => {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const segments = useMemo(() => {
    const parts: Array<{ type: 'markdown' | 'code'; content: string; lang?: string }> = [];
    const codeBlockRegex = /```([\w-]*)\n([\s\S]*?)```/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = codeBlockRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parts.push({ type: 'markdown', content: text.slice(lastIndex, match.index) });
      }
      parts.push({ type: 'code', lang: match[1] || 'text', content: match[2] });
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      parts.push({ type: 'markdown', content: text.slice(lastIndex) });
    }
    return parts;
  }, [text]);

  const handleCopy = (code: string, idx: number) => {
    void navigator.clipboard.writeText(code);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx((curr) => (curr === idx ? null : curr)), 1500);
  };

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const codeEl = target.closest('code');
    if (codeEl && !codeEl.closest('pre')) {
      const raw = (codeEl.textContent || '').trim();
      // Detect likely file paths like src/foo.ts or D:\path\file.py:42
      if (/^([a-zA-Z]:[\\/]|[\w./-]+[\\/])[\w./-]+\.[a-zA-Z0-9]+(:\d+)?$/.test(raw)) {
        const lineMatch = raw.match(/^(.*):(\d+)$/);
        if (lineMatch) {
          onOpenFile(lineMatch[1], Number(lineMatch[2]));
        } else {
          onOpenFile(raw);
        }
      }
    }
  };

  return (
    <div className="md-body" onClick={handleClick}>
      {segments.map((seg, idx) => {
        if (seg.type === 'code') {
          return (
            <div key={idx} className="md-code-block">
              <div className="md-code-header">
                <span className="md-code-lang">{seg.lang}</span>
                <button
                  type="button"
                  className="md-copy-btn"
                  onClick={() => handleCopy(seg.content, idx)}
                  title="复制代码"
                >
                  {copiedIdx === idx ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedIdx === idx ? '已复制' : '复制'}</span>
                </button>
              </div>
              <pre>
                <code>{seg.content}</code>
              </pre>
            </div>
          );
        }
        const html = marked.parse(seg.content) as string;
        return <div key={idx} dangerouslySetInnerHTML={{ __html: html }} />;
      })}
      {isStreaming && <span className="streaming-cursor" />}
    </div>
  );
};
