import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ImageAttachment, SessionSummary, TimelineItem } from '../protocol/types';

function normalizePath(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

function getFactorySessionsDir(): string {
  return path.join(os.homedir(), '.factory', 'sessions');
}

function readFirstLine(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const chunk = buf.toString('utf8', 0, bytesRead);
    const nl = chunk.indexOf('\n');
    return (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (b && typeof b === 'object') {
        const obj = b as Record<string, unknown>;
        if (obj.type === 'text' && typeof obj.text === 'string') {
          return obj.text;
        }
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractFilePath(input: Record<string, unknown>): string | undefined {
  for (const key of ['file_path', 'filePath', 'path', 'target_file', 'filename']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function summarizeTool(name: string, input: Record<string, unknown>): string {
  if (typeof input.summary === 'string' && input.summary.trim()) {
    return input.summary.trim();
  }
  if (typeof input.command === 'string' && input.command.trim()) {
    const cmd = input.command.trim();
    return `运行命令: ${cmd.length > 70 ? cmd.slice(0, 70) + '...' : cmd}`;
  }
  const fp = extractFilePath(input);
  if (fp) {
    const base = path.basename(fp);
    const n = name.toLowerCase();
    if (n.includes('read') || n.includes('view')) return `读取文件 ${base}`;
    if (n.includes('edit') || n.includes('write') || n.includes('create') || n.includes('patch')) {
      return `编辑文件 ${base}`;
    }
    return `${name}: ${base}`;
  }
  if (typeof input.pattern === 'string') return `搜索 "${input.pattern}"`;
  if (typeof input.query === 'string') return `搜索 "${input.query}"`;
  return name;
}

export function listLocalDroidSessions(workspaceCwd?: string): SessionSummary[] {
  const root = getFactorySessionsDir();
  if (!fs.existsSync(root)) {
    return [];
  }

  const targetCwd = workspaceCwd ? normalizePath(workspaceCwd) : null;
  const results: SessionSummary[] = [];

  let subdirs: fs.Dirent[];
  try {
    subdirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const dir of subdirs) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(root, dir.name);

    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const fullPath = path.join(dirPath, file.name);
      const firstLine = readFirstLine(fullPath);
      if (!firstLine) continue;

      try {
        const meta = JSON.parse(firstLine) as Record<string, unknown>;
        if (meta.type !== 'session_start') continue;

        const id = String(meta.id || file.name.replace(/\.jsonl$/, ''));
        const cwd = typeof meta.cwd === 'string' ? meta.cwd : '';
        if (targetCwd && cwd && normalizePath(cwd) !== targetCwd) {
          continue;
        }

        const stat = fs.statSync(fullPath);
        // Skip completely empty/unused sessions (only session_start line)
        if (stat.size < 350) continue;

        const title =
          typeof meta.title === 'string' && meta.title.trim()
            ? meta.title.trim()
            : '未命名会话';

        results.push({
          id,
          title,
          cwd,
          createdAt: stat.birthtimeMs || stat.mtimeMs,
          updatedAt: stat.mtimeMs,
        });
      } catch {
        // ignore malformed jsonl
      }
    }
  }

  return results.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 80);
}

function findSessionFile(sessionId: string): string | null {
  const root = getFactorySessionsDir();
  if (!fs.existsSync(root)) return null;

  const targetName = `${sessionId}.jsonl`;
  try {
    const subdirs = fs.readdirSync(root, { withFileTypes: true });
    for (const dir of subdirs) {
      if (!dir.isDirectory()) continue;
      const candidate = path.join(root, dir.name, targetName);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function loadLocalDroidSessionTimeline(sessionId: string): {
  title?: string;
  items: TimelineItem[];
} {
  const filePath = findSessionFile(sessionId);
  if (!filePath) {
    return { items: [] };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { items: [] };
  }

  let title: string | undefined;
  const items: TimelineItem[] = [];
  const toolIndex = new Map<string, Extract<TimelineItem, { kind: 'tool' }>>();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (entry.type === 'session_start' && typeof entry.title === 'string') {
      title = entry.title.trim();
      continue;
    }

    if (entry.type !== 'message') continue;
    const msg = entry.message as Record<string, unknown> | undefined;
    if (!msg || msg.visibility === 'llm_only') continue;

    const id = String(entry.id || `hist-${items.length}`);
    const role = String(msg.role || '');
    const createdAt =
      typeof entry.timestamp === 'string'
        ? Date.parse(entry.timestamp) || Date.now()
        : Date.now();
    const content = msg.content;

    if (role === 'user') {
      if (Array.isArray(content)) {
        // Attach any tool_result blocks to prior tool items
        for (const block of content) {
          if (block && typeof block === 'object') {
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
              const tool = toolIndex.get(b.tool_use_id);
              if (tool) {
                tool.status = b.is_error ? 'error' : 'completed';
                const out = extractText(b.content);
                if (out) {
                  tool.output = out.length > 4000 ? out.slice(0, 4000) + '\n... (truncated)' : out;
                }
              }
            }
          }
        }
      }

      const text = extractText(content);
      const images: ImageAttachment[] = [];
      if (Array.isArray(content)) {
        for (let i = 0; i < content.length; i++) {
          const block = content[i];
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'image') {
            const src = (b.source as Record<string, unknown> | undefined) || b;
            const data = typeof src.data === 'string' ? src.data : '';
            const mediaType =
              typeof src.media_type === 'string'
                ? src.media_type
                : typeof src.mediaType === 'string'
                  ? src.mediaType
                  : 'image/png';
            if (data) {
              images.push({
                id: `hist-img-${id}-${i}`,
                name: `image-${i + 1}`,
                mediaType,
                data,
              });
            }
          }
        }
      }
      if (msg.systemNotice === true && text) {
        items.push({
          kind: 'notice',
          id,
          text,
          tone: 'warning',
          createdAt,
        });
      } else if ((text && !text.startsWith('<system-reminder>')) || images.length > 0) {
        items.push({
          kind: 'user',
          id,
          text,
          ...(images.length > 0 ? { images } : {}),
          createdAt,
        });
      }
    } else if (role === 'assistant') {
      const blocks = Array.isArray(content) ? content : [];
      const text = extractText(blocks);
      const thinking = blocks
        .map((b) =>
          b && typeof b === 'object' && (b as Record<string, unknown>).type === 'thinking'
            ? String((b as Record<string, unknown>).thinking || '')
            : ''
        )
        .filter(Boolean)
        .join('\n\n');
      if (text || thinking) {
        items.push({
          kind: 'assistant',
          id,
          text,
          ...(thinking ? { thinking } : {}),
          isStreaming: false,
          isThinkingStreaming: false,
          createdAt,
          modelId: typeof msg.modelId === 'string' ? msg.modelId : undefined,
        });
      }

      for (const block of blocks) {
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_use') {
            const toolId = String(b.id || `tool-${items.length}`);
            const toolName = String(b.name || 'Tool');
            const input = (b.input as Record<string, unknown>) || {};
            const scriptExec = b.scriptExecution as Record<string, unknown> | undefined;
            const outerToolUseId =
              scriptExec && typeof scriptExec.outerToolUseId === 'string'
                ? scriptExec.outerToolUseId
                : undefined;

            const toolItem: Extract<TimelineItem, { kind: 'tool' }> = {
              kind: 'tool',
              id: toolId,
              outerToolUseId,
              name: toolName,
              status: 'completed',
              summary: summarizeTool(toolName, input),
              input,
              filePath: extractFilePath(input),
              createdAt,
            };
            items.push(toolItem);
            toolIndex.set(toolId, toolItem);
          }
        }
      }
    }
  }

  return { title, items: items.slice(-250) };
}

export function formatSessionContextForPrompt(
  sessionId: string,
  fallbackTitle?: string,
  maxChars = 10000
): string {
  const { title, items } = loadLocalDroidSessionTimeline(sessionId);
  const resolvedTitle = title || fallbackTitle || sessionId;

  const lines: string[] = [];
  for (const item of items) {
    if (item.kind === 'user' && item.text.trim()) {
      lines.push(`[User]: ${item.text.trim()}`);
    } else if (item.kind === 'assistant' && item.text.trim()) {
      lines.push(`[Assistant]: ${item.text.trim()}`);
    }
  }

  if (lines.length === 0) {
    return `[Referenced Session: "${resolvedTitle}" (id: ${sessionId}) - no text messages found]`;
  }

  // Keep the most recent turns within maxChars so context stays focused
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = lines[i];
    if (total + entry.length + 2 > maxChars && kept.length > 0) {
      kept.unshift('... (earlier messages omitted) ...');
      break;
    }
    kept.unshift(entry);
    total += entry.length + 2;
  }

  return `[Referenced Session: "${resolvedTitle}" (id: ${sessionId})]\n${kept.join('\n\n')}\n[/Referenced Session]`;
}

export function deleteLocalDroidSession(sessionId: string): boolean {
  const root = getFactorySessionsDir();
  if (!fs.existsSync(root)) return false;

  let removed = false;
  const targets = [
    `${sessionId}.jsonl`,
    `${sessionId}.settings.json`,
    `${sessionId}.settings.json.bak`,
  ];

  try {
    const subdirs = fs.readdirSync(root, { withFileTypes: true });
    for (const dir of subdirs) {
      if (!dir.isDirectory()) continue;
      for (const fileName of targets) {
        const candidate = path.join(root, dir.name, fileName);
        if (fs.existsSync(candidate)) {
          try {
            fs.unlinkSync(candidate);
            removed = true;
          } catch {
            // ignore locked/unremovable files
          }
        }
      }
    }
  } catch {
    return removed;
  }

  return removed;
}
