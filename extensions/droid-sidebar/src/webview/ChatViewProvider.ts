import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DroidClient } from '../protocol/droidClient';
import {
  ActiveEditorInfo,
  AskUserQuestion,
  AskUserRequestItem,
  AttachedContext,
  CommandModalData,
  DroidMcpSummary,
  DroidModelInfo,
  DroidSessionSettings,
  DroidTokenUsage,
  ExtensionToWebviewMessage,
  ImageAttachment,
  PermissionRequestItem,
  SlashCommandItem,
  TimelineItem,
  WebviewStateSnapshot,
  WebviewToExtensionMessage,
} from '../protocol/types';
import { SessionStore } from '../sessions/sessionStore';
import {
  deleteLocalDroidSession,
  formatSessionContextForPrompt,
  listLocalDroidSessions,
  loadLocalDroidSessionTimeline,
} from '../sessions/droidHistoryReader';

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            return b.text;
          }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'thinking' && typeof b.thinking === 'string') {
          return b.thinking;
        }
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function extractImagesFromContent(content: unknown): ImageAttachment[] {
  if (!Array.isArray(content)) return [];
  const images: ImageAttachment[] = [];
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
          id: `img-${i}-${data.slice(0, 12)}`,
          name: `image-${i + 1}`,
          mediaType,
          data,
        });
      }
    }
  }
  return images;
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
  if (typeof input.pattern === 'string') {
    return `搜索 "${input.pattern}"`;
  }
  if (typeof input.query === 'string') {
    return `搜索 "${input.query}"`;
  }
  return name;
}

const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  { name: 'limits', description: '查看当前额度用量与超额偏好', group: 'builtin', action: 'run' },
  { name: 'status', description: '查看当前会话状态、模型、目录与统计信息', group: 'builtin', action: 'run' },
  { name: 'skills', description: '查看当前已加载的全部技能列表与源码', group: 'builtin', action: 'run' },
  { name: 'mcp', description: '查看已配置的 MCP 服务器连接状态', group: 'builtin', action: 'run' },
  { name: 'models', description: '查看并一键切换可用模型', group: 'builtin', action: 'run' },
  { name: 'cost', description: '查看当前会话 Token 与 Factory Credits 消耗', group: 'builtin', action: 'run' },
  { name: 'doctor', description: '运行 droid doctor 诊断连接、配置与认证状态', group: 'builtin', action: 'run' },
  { name: 'compact', description: '手动压缩当前会话上下文以释放窗口', group: 'builtin', action: 'run' },
  { name: 'new', description: '开启一个全新的 Droid 会话', group: 'builtin', action: 'run' },
  { name: 'clear', description: '清空当前对话并开启新会话', group: 'builtin', action: 'run' },
  { name: 'history', description: '打开最近历史会话列表', group: 'builtin', action: 'run' },
  { name: 'sessions', description: '打开最近历史会话列表', group: 'builtin', action: 'run' },
  { name: 'cwd', description: '查看当前会话的工作目录', group: 'builtin', action: 'run' },
  { name: 'settings', description: '打开 Droid Sidebar 插件设置', group: 'builtin', action: 'run' },
  { name: 'account', description: '在浏览器中打开 Factory 账户页面', group: 'builtin', action: 'run' },
  { name: 'billing', description: '在浏览器中打开 Factory 账单页面', group: 'builtin', action: 'run' },
  { name: 'terminal', description: '在 VS Code 终端中启动原生 Droid TUI', group: 'builtin', action: 'run' },
  { name: 'help', description: '查看所有可用 / 命令说明', group: 'builtin', action: 'run' },
];

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'droidSidebar.chatView';

  private view?: vscode.WebviewView;
  private client: DroidClient | null = null;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly store: SessionStore;

  private connectionState: WebviewStateSnapshot['connectionState'] = 'disconnected';
  private errorMessage?: string;
  private sessionId?: string;
  private sessionTitle = '新会话';
  private workingState = 'idle';
  private settings: DroidSessionSettings = {};
  private availableModels: DroidModelInfo[] = [];
  private mcpSummary?: DroidMcpSummary;
  private tokenUsage?: DroidTokenUsage;
  private queuedMessages: Array<{ id?: string; text: string }> = [];
  private items: TimelineItem[] = [];
  private pendingPermissions: PermissionRequestItem[] = [];
  private pendingAskUsers: AskUserRequestItem[] = [];
  private slashCommands: SlashCommandItem[] = [...BUILTIN_SLASH_COMMANDS];
  private activeEditor?: ActiveEditorInfo;

  private pushTimer: NodeJS.Timeout | null = null;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.store = new SessionStore(context.globalState);
    this.updateActiveEditorInfo();

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateActiveEditorInfo();
        this.schedulePushState();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('droidSidebar.includeActiveFileContext')) {
          this.updateActiveEditorInfo();
          this.schedulePushState();
        }
      })
    );
  }

  private getWorkspaceCwd(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder) {
      return folder.uri.fsPath;
    }
    const active = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (active && fs.existsSync(active)) {
      return path.dirname(active);
    }
    return os.homedir();
  }

  private updateActiveEditorInfo(): void {
    const cfg = vscode.workspace.getConfiguration('droidSidebar');
    if (!cfg.get<boolean>('includeActiveFileContext', true)) {
      this.activeEditor = undefined;
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') {
      this.activeEditor = undefined;
      return;
    }

    const filePath = editor.document.uri.fsPath;
    const relativePath = vscode.workspace.asRelativePath(editor.document.uri, false);
    this.activeEditor = {
      filePath,
      relativePath,
      fileName: path.basename(filePath),
    };
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
      ],
    };

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        void this.handleWebviewMessage(msg);
      },
      undefined,
      this.disposables
    );

    webviewView.onDidDispose(() => {
      this.view = undefined;
    });
  }

  public async newSession(): Promise<void> {
    this.items = [];
    this.pendingPermissions = [];
    this.pendingAskUsers = [];
    this.queuedMessages = [];
    this.tokenUsage = undefined;
    this.sessionTitle = '新会话';
    this.workingState = 'idle';
    await this.startSession();
    this.postMessage({ type: 'focusInput' });
  }

  public async restart(): Promise<void> {
    await this.startSession(this.sessionId);
  }

  public attachCurrentSelection(): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      return;
    }
    const sel = editor.selection;
    const filePath = editor.document.uri.fsPath;
    const relativePath = vscode.workspace.asRelativePath(editor.document.uri, false);
    const startLine = sel.start.line + 1;
    const endLine = sel.end.line + 1;
    const content = editor.document.getText(sel);

    const attachment: AttachedContext = {
      id: `sel:${filePath}:${startLine}-${endLine}`,
      type: 'selection',
      label: `${path.basename(filePath)}:${startLine}-${endLine}`,
      filePath,
      relativePath,
      startLine,
      endLine,
      content,
    };

    this.postMessage({ type: 'attachContext', payload: attachment });
  }

  private async startSession(resumeSessionId?: string): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('droidSidebar');
    const executablePath = cfg.get<string>('executablePath', 'droid');
    const defaultAutonomy = cfg.get<string>('defaultAutonomyLevel', 'high');
    const cwd = this.getWorkspaceCwd();

    this.connectionState = 'connecting';
    this.errorMessage = undefined;
    this.workingState = 'idle';
    this.pendingPermissions = [];
    this.pendingAskUsers = [];
    this.pushStateNow();

    this.client?.stop();
    const client = new DroidClient(executablePath);
    this.client = client;

    client.on('notification', (notif: Record<string, unknown>) => {
      this.handleDroidNotification(notif);
    });

    client.on('serverRequest', (req: { id: string; method: string; params: Record<string, unknown> }) => {
      this.handleDroidServerRequest(req);
    });

    client.on('error', (err: Error) => {
      this.connectionState = 'error';
      this.errorMessage = err.message;
      this.workingState = 'idle';
      this.pushStateNow();
    });

    client.on('exit', ({ code }: { code: number | null }) => {
      if (this.client === client && this.connectionState === 'ready') {
        this.connectionState = 'error';
        this.errorMessage = `Droid 进程意外退出 (code=${code ?? 'unknown'})`;
        this.workingState = 'idle';
        this.pushStateNow();
      }
    });

    try {
      const res = await client.spawnAndStart(cwd, {
        resumeSessionId,
        autonomyLevel: defaultAutonomy,
        modelId: this.settings.modelId,
        reasoningEffort: this.settings.reasoningEffort,
      });

      this.sessionId = res.sessionId;
      if (res.settings) {
        this.settings = { ...this.settings, ...res.settings };
      }
      if (Array.isArray(res.availableModels)) {
        this.availableModels = res.availableModels;
      }

      if (resumeSessionId) {
        const saved = this.store.loadTimeline(resumeSessionId);
        if (saved.length > 0) {
          this.items = saved;
        }
        const meta = this.store.list(cwd).find((s) => s.id === resumeSessionId);
        if (meta?.title) {
          this.sessionTitle = meta.title;
        }
      }

      this.connectionState = 'ready';
      this.errorMessage = undefined;
      this.pushStateNow();
      void this.refreshSlashCommands();
    } catch (err) {
      this.connectionState = 'error';
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.pushStateNow();
    }
  }

  private async handleWebviewMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        this.updateActiveEditorInfo();
        if (!this.client || !this.client.isRunning()) {
          await this.startSession();
        } else {
          this.pushStateNow();
        }
        break;
      }

      case 'sendMessage': {
        if (!msg.attachments?.length && !msg.images?.length) {
          const handled = await this.tryHandleBuiltinSlashText(msg.text);
          if (handled) break;
        }
        await this.handleSendUserMessage(msg.text, msg.attachments, msg.images);
        break;
      }

      case 'runSlashCommand': {
        await this.executeSlashCommand(msg.name, msg.args);
        break;
      }

      case 'refreshSlashCommands': {
        await this.refreshSlashCommands();
        break;
      }

      case 'openDroidTerminal': {
        this.openDroidInTerminal(msg.initialCommand);
        break;
      }

      case 'openExternalUrl': {
        if (msg.url) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        }
        break;
      }

      case 'steerMessage': {
        if (this.client?.isRunning() && this.workingState !== 'idle') {
          await this.client.interrupt().catch(() => {});
          await this.waitForIdle(1800);
        }
        await this.handleSendUserMessage(msg.text, msg.attachments, msg.images);
        break;
      }

      case 'promoteQueued': {
        if (this.client?.isRunning()) {
          await this.client.interrupt().catch(() => {});
          await this.waitForIdle(1800);
          // Give Droid a brief moment to auto-dequeue; if queue was cleared on interrupt, re-send
          await new Promise((r) => setTimeout(r, 250));
          if (this.workingState === 'idle' && this.queuedMessages.length === 0 && msg.text) {
            await this.handleSendUserMessage(msg.text);
          }
        }
        break;
      }

      case 'interrupt': {
        if (this.client?.isRunning()) {
          await this.client.interrupt().catch(() => {});
        }
        break;
      }

      case 'newSession': {
        await this.newSession();
        break;
      }

      case 'loadSession': {
        const localData = loadLocalDroidSessionTimeline(msg.sessionId);
        const storedTimeline = this.store.loadTimeline(msg.sessionId);
        this.items = localData.items.length > 0 ? localData.items : storedTimeline;
        const meta = this.getMergedSessions(this.getWorkspaceCwd()).find(
          (s) => s.id === msg.sessionId
        );
        this.sessionTitle = localData.title || meta?.title || '恢复会话';
        await this.startSession(msg.sessionId);
        break;
      }

      case 'deleteSession': {
        this.store.remove(msg.sessionId);
        deleteLocalDroidSession(msg.sessionId);
        if (this.sessionId === msg.sessionId) {
          await this.newSession();
        } else {
          this.pushStateNow();
        }
        break;
      }

      case 'updateSettings': {
        if (this.client?.isRunning()) {
          try {
            await this.client.updateSettings(msg.patch);
            this.settings = { ...this.settings, ...msg.patch };
            this.pushStateNow();
          } catch (err) {
            this.items.push({
              kind: 'notice',
              id: `err-${Date.now()}`,
              text: `更新设置失败: ${err instanceof Error ? err.message : String(err)}`,
              tone: 'error',
              createdAt: Date.now(),
            });
            this.pushStateNow();
          }
        }
        break;
      }

      case 'respondPermission': {
        const idx = this.pendingPermissions.findIndex((p) => p.rpcId === msg.rpcId);
        if (idx >= 0) {
          const [req] = this.pendingPermissions.splice(idx, 1);
          this.client?.sendResponse(req.rpcId, {
            selectedOption: msg.selectedOption,
          });
          this.pushStateNow();
        }
        break;
      }

      case 'respondAskUser': {
        const idx = this.pendingAskUsers.findIndex((a) => a.rpcId === msg.rpcId);
        if (idx >= 0) {
          const [req] = this.pendingAskUsers.splice(idx, 1);
          this.client?.sendResponse(req.rpcId, {
            cancelled: msg.cancelled,
            answers: msg.cancelled ? [] : msg.answers,
          });
          this.pushStateNow();
        }
        break;
      }

      case 'openFile': {
        await this.openFileInEditor(msg.filePath, msg.line);
        break;
      }

      case 'openDiff': {
        await this.openDiffInEditor(msg.filePath);
        break;
      }

      case 'pickFiles': {
        await this.pickWorkspaceFiles();
        break;
      }

      case 'pickImages': {
        await this.pickImageFiles();
        break;
      }

      case 'searchFiles': {
        await this.searchWorkspaceFiles(msg.query);
        break;
      }

      case 'openSettings': {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'droidSidebar');
        break;
      }

      case 'refreshSessions': {
        this.pushStateNow();
        break;
      }

      case 'restart': {
        await this.restart();
        break;
      }
    }
  }

  private async handleSendUserMessage(
    rawText: string,
    attachments?: AttachedContext[],
    images?: ImageAttachment[]
  ): Promise<void> {
    if (!this.client || !this.client.isRunning()) {
      await this.startSession();
    }
    if (!this.client || this.connectionState !== 'ready') {
      return;
    }

    const effectiveText = rawText.trim() || (images && images.length > 0 ? '请查看附件图片' : '');
    if (!effectiveText) {
      return;
    }

    let finalPrompt = effectiveText;
    if (attachments && attachments.length > 0) {
      const blocks = attachments.map((att) => {
        if (att.type === 'session' && att.sessionId) {
          return formatSessionContextForPrompt(att.sessionId, att.label);
        }
        if (att.type === 'selection' && att.content) {
          return `[Context: ${att.relativePath} L${att.startLine}-${att.endLine}]\n\`\`\`\n${att.content}\n\`\`\``;
        }
        return `[Context File: ${att.relativePath}]`;
      });
      finalPrompt = `${blocks.join('\n\n')}\n\n${effectiveText}`;
    }

    const now = Date.now();
    // Save session summary immediately so it appears in history
    if (this.sessionId) {
      const isFirst = this.items.filter((i) => i.kind === 'user').length === 0;
      if (isFirst && this.sessionTitle === '新会话') {
        this.sessionTitle =
          effectiveText.length > 36 ? effectiveText.slice(0, 36) + '...' : effectiveText;
      }
      this.store.upsert({
        id: this.sessionId,
        title: this.sessionTitle,
        cwd: this.getWorkspaceCwd(),
        createdAt: now,
        updatedAt: now,
        preview: effectiveText.slice(0, 80),
      });
    }

    const rpcImages =
      images && images.length > 0
        ? images.map((img) => ({
            type: 'base64' as const,
            data: img.data,
            mediaType: img.mediaType,
          }))
        : undefined;

    try {
      await this.client.addUserMessage(finalPrompt, rpcImages);
    } catch (err) {
      this.items.push({
        kind: 'notice',
        id: `send-err-${Date.now()}`,
        text: `发送失败: ${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        createdAt: Date.now(),
      });
      this.pushStateNow();
    }
  }

  private handleDroidNotification(n: Record<string, unknown>): void {
    const type = String(n.type || '');

    switch (type) {
      case 'settings_updated': {
        if (n.settings && typeof n.settings === 'object') {
          this.settings = { ...this.settings, ...(n.settings as DroidSessionSettings) };
        }
        break;
      }

      case 'queued_messages_changed': {
        const msgs = Array.isArray(n.messages) ? n.messages : [];
        this.queuedMessages = msgs.map((m) => {
          if (typeof m === 'string') {
            return { text: m };
          }
          const obj = (m as Record<string, unknown>) || {};
          const text =
            typeof obj.text === 'string'
              ? obj.text
              : extractTextFromContent(obj.content) || String(obj.message || '');
          return {
            id: typeof obj.id === 'string' ? obj.id : undefined,
            text,
          };
        });
        break;
      }

      case 'mcp_status_changed': {
        if (n.summary && typeof n.summary === 'object') {
          this.mcpSummary = n.summary as DroidMcpSummary;
        }
        break;
      }

      case 'session_title_updated': {
        if (typeof n.title === 'string' && n.title.trim()) {
          this.sessionTitle = n.title.trim();
          if (this.sessionId) {
            this.store.upsert({
              id: this.sessionId,
              title: this.sessionTitle,
              cwd: this.getWorkspaceCwd(),
              createdAt: Date.now(),
              updatedAt: Date.now(),
            });
          }
        }
        break;
      }

      case 'session_token_usage_changed': {
        const usage = (n.cumulativeTokenUsage || n.tokenUsage) as DroidTokenUsage | undefined;
        if (usage) {
          this.tokenUsage = usage;
        }
        break;
      }

      case 'droid_working_state_changed': {
        this.workingState = String(n.newState || 'idle');
        if (this.workingState === 'idle') {
          this.finalizeStreamingMessages();
          this.finalizeRunningTools('completed');
          this.persistCurrentTimeline();
          this.resolveIdleWaiters();
        }
        break;
      }

      case 'thinking_text_delta':
      case 'assistant_thinking_delta': {
        const messageId = String(n.messageId || `stream-${Date.now()}`);
        const delta = String(n.textDelta || n.thinkingDelta || n.delta || '');
        if (!delta) break;

        const existing = this.items.find(
          (item): item is Extract<TimelineItem, { kind: 'assistant' }> =>
            item.kind === 'assistant' && item.id === messageId
        );
        if (existing) {
          existing.thinking = (existing.thinking || '') + delta;
          existing.isThinkingStreaming = true;
        } else {
          this.items.push({
            kind: 'assistant',
            id: messageId,
            text: '',
            thinking: delta,
            isThinkingStreaming: true,
            isStreaming: true,
            createdAt: Date.now(),
            modelId: this.settings.modelId,
          });
        }
        break;
      }

      case 'thinking_text_complete':
      case 'assistant_thinking_complete': {
        const messageId = String(n.messageId || '');
        const existing = this.items.find(
          (item): item is Extract<TimelineItem, { kind: 'assistant' }> =>
            item.kind === 'assistant' && item.id === messageId
        );
        if (existing) {
          existing.isThinkingStreaming = false;
        }
        break;
      }

      case 'assistant_text_delta': {
        const messageId = String(n.messageId || `stream-${Date.now()}`);
        const delta = String(n.textDelta || '');
        if (!delta) break;

        const existing = this.items.find(
          (item): item is Extract<TimelineItem, { kind: 'assistant' }> =>
            item.kind === 'assistant' && item.id === messageId
        );
        if (existing) {
          existing.text += delta;
          existing.isStreaming = true;
        } else {
          this.items.push({
            kind: 'assistant',
            id: messageId,
            text: delta,
            isStreaming: true,
            createdAt: Date.now(),
            modelId: this.settings.modelId,
          });
        }
        break;
      }

      case 'assistant_text_complete': {
        const messageId = String(n.messageId || '');
        const existing = this.items.find(
          (item): item is Extract<TimelineItem, { kind: 'assistant' }> =>
            item.kind === 'assistant' && item.id === messageId
        );
        if (existing) {
          existing.isStreaming = false;
        }
        break;
      }

      case 'create_message': {
        const msg = n.message as Record<string, unknown> | undefined;
        if (!msg || msg.visibility === 'llm_only') break;

        const role = String(msg.role || '');
        const id = String(msg.id || `msg-${Date.now()}`);
        const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : Date.now();

        if (role === 'user') {
          const text = extractTextFromContent(msg.content);
          const images = extractImagesFromContent(msg.content);
          if (msg.systemNotice === true && text) {
            if (!this.items.some((i) => i.id === id)) {
              this.items.push({
                kind: 'notice',
                id,
                text,
                tone: 'warning',
                createdAt,
              });
            }
          } else if ((text || images.length > 0) && !this.items.some((i) => i.id === id)) {
            this.items.push({
              kind: 'user',
              id,
              text,
              ...(images.length > 0 ? { images } : {}),
              createdAt,
            });
          }
        } else if (role === 'assistant') {
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          const text = extractTextFromContent(blocks);
          const thinking = extractThinkingFromContent(blocks);
          if (text || thinking) {
            const existing = this.items.find(
              (item): item is Extract<TimelineItem, { kind: 'assistant' }> =>
                item.kind === 'assistant' && item.id === id
            );
            if (existing) {
              if (text) existing.text = text;
              if (thinking) existing.thinking = thinking;
              existing.isStreaming = false;
              existing.isThinkingStreaming = false;
            } else {
              this.items.push({
                kind: 'assistant',
                id,
                text,
                ...(thinking ? { thinking } : {}),
                isStreaming: false,
                isThinkingStreaming: false,
                createdAt,
                modelId: typeof msg.modelId === 'string' ? msg.modelId : this.settings.modelId,
              });
            }
          }

          for (const block of blocks) {
            if (block && typeof block === 'object') {
              const b = block as Record<string, unknown>;
              if (b.type === 'tool_use') {
                const toolId = String(b.id || `tool-${Date.now()}`);
                const toolName = String(b.name || 'Tool');
                const input = (b.input as Record<string, unknown>) || {};
                const scriptExec = b.scriptExecution as Record<string, unknown> | undefined;
                const outerToolUseId =
                  scriptExec && typeof scriptExec.outerToolUseId === 'string'
                    ? scriptExec.outerToolUseId
                    : undefined;
                this.upsertToolItem(toolId, toolName, input, 'running', outerToolUseId);
              }
            }
          }
        }
        break;
      }

      case 'tool_call': {
        const toolUse = n.toolUse as Record<string, unknown> | undefined;
        if (toolUse) {
          const toolId = String(toolUse.id || `tool-${Date.now()}`);
          const toolName = String(toolUse.name || 'Tool');
          const input = (toolUse.input as Record<string, unknown>) || {};
          this.upsertToolItem(toolId, toolName, input, 'running');
        }
        break;
      }

      case 'tool_progress_update': {
        const toolId = String(n.toolUseId || '');
        const update = n.update as Record<string, unknown> | undefined;
        if (toolId && update) {
          const existing = this.items.find(
            (i): i is Extract<TimelineItem, { kind: 'tool' }> =>
              i.kind === 'tool' && i.id === toolId
          );
          if (existing) {
            if (typeof update.fullOutput === 'string') {
              existing.output = update.fullOutput;
            } else if (typeof update.text === 'string' && update.text) {
              existing.output = (existing.output || '') + update.text;
            }
            if (typeof update.exitCode === 'number') {
              existing.exitCode = update.exitCode;
            }
          }
        }
        break;
      }

      case 'tool_result': {
        const toolId = String(n.toolUseId || '');
        const isError = Boolean(n.isError);
        const output = extractTextFromContent(n.content);
        const existing = this.items.find(
          (i): i is Extract<TimelineItem, { kind: 'tool' }> =>
            i.kind === 'tool' && i.id === toolId
        );
        if (existing) {
          existing.status = isError ? 'error' : 'completed';
          if (output) {
            existing.output = output;
          }
        }
        break;
      }

      case 'context_compacted':
      case 'compaction_completed':
      case 'session_compacted': {
        this.items.push({
          kind: 'notice',
          id: `compact-${Date.now()}`,
          text: '上下文已自动压缩',
          tone: 'compaction',
          createdAt: Date.now(),
        });
        break;
      }

      case 'agent_turn_completed': {
        this.finalizeStreamingMessages();
        const reason = String(n.reason || 'completed');
        this.finalizeRunningTools(reason === 'completed' ? 'completed' : 'error');
        const usage = (n.cumulativeTokenUsage || n.tokenUsage) as DroidTokenUsage | undefined;
        if (usage) {
          this.tokenUsage = usage;
        }
        this.persistCurrentTimeline();
        break;
      }

      case 'error': {
        this.finalizeStreamingMessages();
        this.finalizeRunningTools('error');
        this.workingState = 'idle';
        const errMsg =
          typeof n.message === 'string'
            ? n.message
            : typeof n.error === 'string'
              ? n.error
              : JSON.stringify(n);
        this.items.push({
          kind: 'notice',
          id: `err-${Date.now()}`,
          text: errMsg,
          tone: 'error',
          createdAt: Date.now(),
        });
        this.persistCurrentTimeline();
        break;
      }
    }

    this.schedulePushState();
  }

  private handleDroidServerRequest(req: {
    id: string;
    method: string;
    params: Record<string, unknown>;
  }): void {
    // Handle AskUser interactive questions
    if (req.method === 'droid.ask_user') {
      const rawQuestions = Array.isArray(req.params.questions)
        ? (req.params.questions as Array<Record<string, unknown>>)
        : [];
      const questions: AskUserQuestion[] = rawQuestions.map((q, idx) => {
        const rawOpts = Array.isArray(q.options) ? q.options : [];
        const options = rawOpts.map((o) =>
          typeof o === 'string' ? o : String((o as Record<string, unknown>)?.label || '')
        );
        const optionDescriptions = Array.isArray(q.optionDescriptions)
          ? (q.optionDescriptions as string[])
          : rawOpts.map((o) =>
              typeof o === 'object' && o !== null && typeof (o as Record<string, unknown>).description === 'string'
                ? String((o as Record<string, unknown>).description)
                : ''
            );
        return {
          index: typeof q.index === 'number' ? q.index : idx + 1,
          topic: String(q.topic || q.header || `问题 ${idx + 1}`),
          question: String(q.question || ''),
          options,
          optionDescriptions,
          multiSelect: Boolean(q.multiSelect),
        };
      });

      this.pendingAskUsers.push({
        rpcId: req.id,
        toolCallId: typeof req.params.toolCallId === 'string' ? req.params.toolCallId : undefined,
        questions,
      });
      this.pushStateNow();
      return;
    }

    // Extract human-readable tool name, title, and command/details from params.toolUses
    const toolUses = Array.isArray(req.params.toolUses)
      ? (req.params.toolUses as Array<Record<string, unknown>>)
      : [];

    let toolName = String(req.params.toolName || req.params.tool || 'Tool');
    let title = String(req.params.title || req.params.summary || '');
    const detailLines: string[] = [];

    if (toolUses.length > 0) {
      const first = toolUses[0];
      const toolUse = (first.toolUse as Record<string, unknown> | undefined) || {};
      const details = (first.details as Record<string, unknown> | undefined) || {};
      const calls = Array.isArray(details.calls)
        ? (details.calls as Array<Record<string, unknown>>)
        : [];

      if (calls.length > 0) {
        const call0 = calls[0];
        toolName = String(call0.toolName || toolUse.name || toolName);
        const toolInput = (call0.toolInput as Record<string, unknown> | undefined) || {};
        const conf = (call0.confirmation as Record<string, unknown> | undefined) || {};
        const impact = conf.impactLevel || details.impactLevel;
        const summary = typeof toolInput.summary === 'string' ? toolInput.summary : '';
        if (!title) {
          title = summary
            ? `${toolName}: ${summary}${impact ? ` (${impact} 风险)` : ''}`
            : `请求执行 ${toolName}${impact ? ` (${impact} 风险)` : ''}`;
        }
        for (const c of calls) {
          const ci = (c.toolInput as Record<string, unknown> | undefined) || {};
          const cc = (c.confirmation as Record<string, unknown> | undefined) || {};
          const cmd =
            typeof cc.fullCommand === 'string'
              ? cc.fullCommand
              : typeof ci.command === 'string'
                ? ci.command
                : '';
          if (cmd) {
            detailLines.push(`$ ${cmd}`);
          } else if (typeof ci.file_path === 'string' || typeof ci.path === 'string') {
            detailLines.push(`${c.toolName || 'Tool'}: ${ci.file_path || ci.path}`);
          }
        }
      } else {
        toolName = String(toolUse.name || toolName);
        const input = (toolUse.input as Record<string, unknown> | undefined) || {};
        if (!title) {
          title = `请求执行 ${toolName}`;
        }
        if (typeof input.command === 'string') {
          detailLines.push(`$ ${input.command}`);
        } else if (typeof input.script === 'string') {
          detailLines.push(input.script);
        } else if (Object.keys(input).length > 0) {
          detailLines.push(JSON.stringify(input, null, 2));
        }
      }
    }

    if (!title) {
      title = `请求执行 ${toolName}`;
    }

    const detail =
      detailLines.length > 0
        ? detailLines.join('\n')
        : typeof req.params.command === 'string'
          ? `$ ${req.params.command}`
          : typeof req.params.description === 'string'
            ? req.params.description
            : JSON.stringify(req.params, null, 2);

    // Use Droid's native options verbatim so selectedOption always matches protocol
    const rawOptions = Array.isArray(req.params.options)
      ? (req.params.options as Array<Record<string, unknown>>)
      : [];

    const options: PermissionRequestItem['options'] =
      rawOptions.length > 0
        ? rawOptions
            .filter((o) => typeof o.value === 'string' && o.value.length > 0)
            .map((o) => {
              const value = String(o.value);
              const rawLabel = typeof o.label === 'string' ? o.label : value;
              const label =
                value === 'proceed_once'
                  ? '允许一次'
                  : value === 'cancel'
                    ? '拒绝 / 取消'
                    : value === 'proceed_always'
                      ? `始终允许 (${rawLabel.replace(/^Yes,\s*/i, '')})`
                      : rawLabel;
              const tone: 'primary' | 'secondary' | 'danger' =
                value === 'proceed_once'
                  ? 'primary'
                  : value === 'cancel'
                    ? 'danger'
                    : 'secondary';
              return { value, label, tone };
            })
        : [
            { value: 'proceed_once', label: '允许一次', tone: 'primary' },
            { value: 'proceed_always', label: '始终允许', tone: 'secondary' },
            { value: 'cancel', label: '拒绝 / 取消', tone: 'danger' },
          ];

    this.pendingPermissions.push({
      rpcId: req.id,
      toolName,
      title,
      detail,
      options,
      rawParams: req.params,
    });

    this.pushStateNow();
  }

  private upsertToolItem(
    id: string,
    name: string,
    input: Record<string, unknown>,
    status: 'running' | 'completed' | 'error',
    outerToolUseId?: string
  ): void {
    const existing = this.items.find(
      (i): i is Extract<TimelineItem, { kind: 'tool' }> => i.kind === 'tool' && i.id === id
    );
    const summary = summarizeTool(name, input);
    const filePath = extractFilePath(input);

    if (existing) {
      existing.name = name;
      existing.input = input;
      existing.summary = summary;
      if (filePath) existing.filePath = filePath;
      if (outerToolUseId) existing.outerToolUseId = outerToolUseId;
      if (existing.status === 'running') {
        existing.status = status;
      }
    } else {
      this.items.push({
        kind: 'tool',
        id,
        outerToolUseId,
        name,
        status,
        summary,
        input,
        filePath,
        createdAt: Date.now(),
      });
    }
  }

  private finalizeStreamingMessages(): void {
    for (const item of this.items) {
      if (item.kind === 'assistant') {
        if (item.isStreaming) item.isStreaming = false;
        if (item.isThinkingStreaming) item.isThinkingStreaming = false;
      }
    }
  }

  private finalizeRunningTools(finalStatus: 'completed' | 'error'): void {
    for (const item of this.items) {
      if (item.kind === 'tool' && item.status === 'running') {
        item.status = finalStatus;
        if (finalStatus === 'error' && !item.output) {
          item.output = '执行已中断（上游连接中断或超时）';
        }
      }
    }
  }

  private waitForIdle(timeoutMs = 1500): Promise<void> {
    if (this.workingState === 'idle') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.idleWaiters.push(finish);
    });
  }

  private resolveIdleWaiters(): void {
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const fn of waiters) {
      fn();
    }
  }

  private persistCurrentTimeline(): void {
    if (!this.sessionId) return;
    this.store.saveTimeline(this.sessionId, this.items);
    this.store.upsert({
      id: this.sessionId,
      title: this.sessionTitle,
      cwd: this.getWorkspaceCwd(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }

  private resolveWorkspaceFile(filePath: string): vscode.Uri | null {
    const cwd = this.getWorkspaceCwd();
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    if (fs.existsSync(resolved)) {
      return vscode.Uri.file(resolved);
    }
    return null;
  }

  private async openFileInEditor(filePath: string, line?: number): Promise<void> {
    const uri = this.resolveWorkspaceFile(filePath);
    if (!uri) {
      void vscode.window.showWarningMessage(`找不到文件: ${filePath}`);
      return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    if (line && line > 0) {
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }
  }

  private async openDiffInEditor(filePath: string): Promise<void> {
    const uri = this.resolveWorkspaceFile(filePath);
    if (!uri) {
      void vscode.window.showWarningMessage(`找不到文件: ${filePath}`);
      return;
    }
    try {
      await vscode.commands.executeCommand('git.openChange', uri);
    } catch {
      await this.openFileInEditor(filePath);
    }
  }

  private async pickWorkspaceFiles(): Promise<void> {
    const uris = await vscode.workspace.findFiles('**/*', '**/node_modules/**', 200);
    if (uris.length === 0) {
      return;
    }
    const picks = uris.map((uri) => ({
      label: path.basename(uri.fsPath),
      description: vscode.workspace.asRelativePath(uri, false),
      uri,
    }));

    const selected = await vscode.window.showQuickPick(picks, {
      canPickMany: true,
      placeHolder: '选择要附加到 Droid 对话的工作区文件',
    });

    if (!selected) return;
    for (const item of selected) {
      this.postMessage({
        type: 'attachContext',
        payload: {
          id: `file:${item.uri.fsPath}`,
          type: 'file',
          label: item.label,
          filePath: item.uri.fsPath,
          relativePath: item.description,
        },
      });
    }
  }

  private async pickImageFiles(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: '附加图片',
      filters: {
        Images: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
      },
    });
    if (!uris || uris.length === 0) return;

    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
    };

    const payload: ImageAttachment[] = [];
    for (const uri of uris) {
      try {
        const buf = fs.readFileSync(uri.fsPath);
        const ext = path.extname(uri.fsPath).toLowerCase();
        const mediaType = mimeMap[ext] || 'image/png';
        payload.push({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: path.basename(uri.fsPath),
          mediaType,
          data: buf.toString('base64'),
        });
      } catch {
        // ignore unreadable files
      }
    }

    if (payload.length > 0) {
      this.postMessage({ type: 'attachImages', payload });
    }
  }

  private async searchWorkspaceFiles(query: string): Promise<void> {
    const q = (query || '').trim().toLowerCase();
    const glob = q ? `**/*${q.replace(/[*?[\]{}]/g, '')}*` : '**/*';
    const exclude = '{**/node_modules/**,**/.git/**,**/dist/**,**/.next/**,**/__pycache__/**}';
    let uris = await vscode.workspace.findFiles(glob, exclude, 40);
    if (uris.length === 0 && q) {
      // Fallback: broader search + substring filter on relative path
      const all = await vscode.workspace.findFiles('**/*', exclude, 200);
      uris = all
        .filter((u) =>
          vscode.workspace.asRelativePath(u, false).toLowerCase().includes(q)
        )
        .slice(0, 25);
    }

    const files = uris.slice(0, 20).map((uri) => ({
      label: path.basename(uri.fsPath),
      relativePath: vscode.workspace.asRelativePath(uri, false),
      filePath: uri.fsPath,
    }));

    this.postMessage({ type: 'fileSearchResults', query, files });
  }

  private async refreshSlashCommands(): Promise<void> {
    if (!this.client || !this.client.isRunning()) {
      this.slashCommands = [...BUILTIN_SLASH_COMMANDS];
      this.pushStateNow();
      return;
    }

    const [rawCommands, rawSkills] = await Promise.all([
      this.client.listCommands(),
      this.client.listSkills(),
    ]);

    const seen = new Set<string>(BUILTIN_SLASH_COMMANDS.map((c) => c.name));
    const list: SlashCommandItem[] = [...BUILTIN_SLASH_COMMANDS];

    for (const cmd of rawCommands) {
      const name = String(cmd.name || '').replace(/^\/+/, '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      list.push({
        name,
        description: String(cmd.description || '自定义命令').trim().split(/\r?\n/)[0],
        group: 'command',
        filePath: typeof cmd.filePath === 'string' ? cmd.filePath : undefined,
        action: 'insert',
      });
    }

    for (const sk of rawSkills) {
      if (sk.enabled === false) continue;
      const name = String(sk.name || '').replace(/^\/+/, '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const location = typeof sk.location === 'string' ? sk.location : '';
      const rawDesc = String(sk.description || '').trim();
      const firstLine = rawDesc.split(/\r?\n/)[0] || 'Droid 技能';
      list.push({
        name,
        description: firstLine.length > 90 ? firstLine.slice(0, 90) + '...' : firstLine,
        group: location === 'builtin' ? 'builtin_skill' : 'custom_skill',
        filePath: typeof sk.filePath === 'string' ? sk.filePath : undefined,
        location,
        action: 'insert',
      });
    }

    this.slashCommands = list;
    this.pushStateNow();
  }

  private async tryHandleBuiltinSlashText(rawText: string): Promise<boolean> {
    const trimmed = rawText.trim();
    if (!trimmed.startsWith('/')) return false;
    const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return false;
    const name = match[1].toLowerCase();
    const args = (match[2] || '').trim();
    const isBuiltin = BUILTIN_SLASH_COMMANDS.some((c) => c.name === name);
    if (!isBuiltin) return false;
    await this.executeSlashCommand(name, args);
    return true;
  }

  private openDroidInTerminal(initialCommand?: string): void {
    const cwd = this.getWorkspaceCwd();
    const term = vscode.window.createTerminal({
      name: 'Droid CLI',
      cwd,
    });
    term.show();
    if (initialCommand === '/limits') {
      term.sendText('droid');
      setTimeout(() => {
        term.sendText('/limits');
      }, 2200);
    } else if (initialCommand) {
      term.sendText(initialCommand);
    } else {
      term.sendText(this.sessionId ? `droid --resume ${this.sessionId}` : 'droid');
    }
  }

  private runDroidCliCommand(cliArgs: string[], title: string): void {
    const exe = this.client?.getResolvedExecutable() || 'droid';
    const cwd = this.getWorkspaceCwd();
    const displayCmd = `droid ${cliArgs.join(' ')}`;

    this.postMessage({
      type: 'showModal',
      payload: {
        kind: 'cli_output',
        title,
        command: displayCmd,
        loading: true,
        output: '正在执行 Droid CLI...',
      },
    });

    const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    execFile(
      exe,
      cliArgs,
      {
        cwd,
        timeout: 20000,
        maxBuffer: 1024 * 1024,
        shell: needsShell,
        windowsHide: true,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      },
      (err, stdout, stderr) => {
        const clean = (s: string) =>
          s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
        const combined = [clean(stdout || ''), clean(stderr || '')]
          .filter(Boolean)
          .join('\n\n');
        this.postMessage({
          type: 'showModal',
          payload: {
            kind: 'cli_output',
            title,
            command: displayCmd,
            loading: false,
            output: combined || (err ? err.message : '(无输出)'),
            isError: Boolean(err && !stdout),
          },
        });
      }
    );
  }

  private showModal(payload: CommandModalData): void {
    this.postMessage({ type: 'showModal', payload });
  }

  private async executeSlashCommand(rawName: string, args?: string): Promise<void> {
    const name = rawName.replace(/^\/+/, '').toLowerCase();
    const cwd = this.getWorkspaceCwd();

    switch (name) {
      case 'new':
      case 'clear': {
        await this.newSession();
        return;
      }

      case 'history':
      case 'sessions': {
        this.postMessage({ type: 'openHistory' });
        return;
      }

      case 'limits': {
        const tok = this.tokenUsage;
        this.showModal({
          kind: 'limits',
          title: '额度使用限制与超额偏好 (/limits)',
          rows: [
            {
              label: '当前会话输入 Tokens',
              value: (tok?.inputTokens || 0).toLocaleString(),
              mono: true,
            },
            {
              label: '当前会话输出 Tokens',
              value: (tok?.outputTokens || 0).toLocaleString(),
              mono: true,
            },
            {
              label: '当前会话缓存命中',
              value: (tok?.cacheReadTokens || 0).toLocaleString(),
              mono: true,
            },
            {
              label: 'Factory Credits',
              value:
                tok?.factoryCredits !== undefined
                  ? tok.factoryCredits.toLocaleString()
                  : '0',
              mono: true,
            },
          ],
          note: 'Droid CLI v1.37 暂未向 stream-jsonrpc 或非交互子命令开放 5h/7d/30d 实时额度条数据。你可以点击下方按钮直接在终端唤起原生 Droid TUI 查看实时进度条，或前往 Factory 账单页管理超额偏好。',
          billingUrl: 'https://app.factory.ai/settings/billing',
        });
        return;
      }

      case 'terminal': {
        this.openDroidInTerminal();
        return;
      }

      case 'doctor': {
        this.runDroidCliCommand(['doctor'], 'Droid 环境诊断 (droid doctor)');
        return;
      }

      case 'settings': {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'droidSidebar');
        return;
      }

      case 'account': {
        await vscode.env.openExternal(vscode.Uri.parse('https://app.factory.ai/settings/account'));
        return;
      }

      case 'billing': {
        await vscode.env.openExternal(vscode.Uri.parse('https://app.factory.ai/settings/billing'));
        return;
      }

      case 'cwd': {
        this.showModal({
          kind: 'status',
          title: '当前工作目录 (/cwd)',
          rows: [{ label: '工作目录', value: cwd, mono: true }],
        });
        return;
      }

      case 'compact': {
        if (!this.client?.isRunning()) return;
        this.items.push({
          kind: 'notice',
          id: `cmd-compact-start-${Date.now()}`,
          text: '正在压缩当前会话上下文...',
          tone: 'compaction',
          createdAt: Date.now(),
        });
        this.pushStateNow();
        try {
          await this.client.compactSession();
          this.items.push({
            kind: 'notice',
            id: `cmd-compact-done-${Date.now()}`,
            text: '会话上下文压缩完成',
            tone: 'compaction',
            createdAt: Date.now(),
          });
        } catch (err) {
          this.items.push({
            kind: 'notice',
            id: `cmd-compact-err-${Date.now()}`,
            text: `压缩上下文提示: ${err instanceof Error ? err.message : String(err)}`,
            tone: 'warning',
            createdAt: Date.now(),
          });
        }
        this.pushStateNow();
        return;
      }

      case 'status': {
        const model =
          this.availableModels.find((m) => m.modelId === this.settings.modelId)?.displayName ||
          this.settings.modelId ||
          '未知';
        const skillCount = this.slashCommands.filter(
          (c) => c.group === 'custom_skill' || c.group === 'builtin_skill'
        ).length;
        const tok = this.tokenUsage;
        this.showModal({
          kind: 'status',
          title: '当前 Droid 会话状态 (/status)',
          rows: [
            { label: '会话 ID', value: this.sessionId || '未连接', mono: true },
            { label: '工作目录', value: cwd, mono: true },
            {
              label: '当前模型',
              value: `${model}（推理: ${this.settings.reasoningEffort || 'default'}）`,
            },
            {
              label: '自主权限',
              value: `${this.settings.autonomyLevel || 'high'} (${this.settings.autonomyMode || 'auto-high'})`,
              mono: true,
            },
            { label: '已加载技能', value: `${skillCount} 个` },
            {
              label: 'MCP 服务器',
              value: this.mcpSummary
                ? `${this.mcpSummary.connected}/${this.mcpSummary.total} 已连接`
                : '0',
            },
            {
              label: '累计 Token',
              value: tok
                ? `输入 ${tok.inputTokens.toLocaleString()} / 输出 ${tok.outputTokens.toLocaleString()} / 缓存 ${(tok.cacheReadTokens || 0).toLocaleString()}`
                : '0',
              mono: true,
            },
          ],
        });
        return;
      }

      case 'cost': {
        const tok = this.tokenUsage;
        this.showModal({
          kind: 'status',
          title: '当前会话用量统计 (/cost)',
          rows: [
            { label: '输入 Tokens', value: (tok?.inputTokens || 0).toLocaleString(), mono: true },
            { label: '输出 Tokens', value: (tok?.outputTokens || 0).toLocaleString(), mono: true },
            { label: '思考 Tokens', value: (tok?.thinkingTokens || 0).toLocaleString(), mono: true },
            {
              label: '缓存创建 Tokens',
              value: (tok?.cacheCreationTokens || 0).toLocaleString(),
              mono: true,
            },
            {
              label: '缓存命中 Tokens',
              value: (tok?.cacheReadTokens || 0).toLocaleString(),
              mono: true,
            },
            {
              label: 'Factory Credits',
              value:
                tok?.factoryCredits !== undefined
                  ? tok.factoryCredits.toLocaleString()
                  : '0',
              mono: true,
            },
          ],
        });
        return;
      }

      case 'mcp': {
        const res = this.client?.isRunning()
          ? await this.client.listMcpServers()
          : { servers: [] };
        this.showModal({
          kind: 'mcp',
          title: `MCP 服务器 (${res.servers.length})`,
          servers: res.servers.map((s) => ({
            name: String(s.name || s.id || 'unknown'),
            status: String(s.status || s.state || 'unknown'),
            detail: typeof s.url === 'string' ? s.url : typeof s.command === 'string' ? s.command : undefined,
          })),
        });
        return;
      }

      case 'models': {
        const visible = this.availableModels.filter((m) => !m.deprecated);
        this.showModal({
          kind: 'models',
          title: `可用模型 (${visible.length})`,
          currentModelId: this.settings.modelId,
          models: visible,
        });
        return;
      }

      case 'skills': {
        await this.refreshSlashCommands();
        const skills = this.slashCommands.filter(
          (c) => c.group === 'custom_skill' || c.group === 'builtin_skill'
        );
        this.showModal({
          kind: 'skills',
          title: `已加载技能 (${skills.length})`,
          skills,
        });
        return;
      }

      case 'help': {
        const skillCount = this.slashCommands.filter(
          (c) => c.group === 'custom_skill' || c.group === 'builtin_skill'
        ).length;
        this.showModal({
          kind: 'help',
          title: 'Droid 斜杠命令一览 (/help)',
          commands: BUILTIN_SLASH_COMMANDS,
          skillCount,
        });
        return;
      }

      default: {
        // Non-builtin command / skill: forward directly to Droid as user message
        const fullText = args ? `/${name} ${args}` : `/${name}`;
        await this.handleSendUserMessage(fullText);
      }
    }
  }

  private getMergedSessions(cwd: string) {
    const localSessions = listLocalDroidSessions(cwd);
    const storedSessions = this.store.list(cwd);
    const byId = new Map<string, (typeof localSessions)[number]>();

    for (const s of localSessions) {
      byId.set(s.id, s);
    }
    for (const s of storedSessions) {
      const existing = byId.get(s.id);
      if (!existing) {
        byId.set(s.id, s);
      } else {
        byId.set(s.id, {
          ...existing,
          title:
            existing.title && existing.title !== '未命名会话'
              ? existing.title
              : s.title,
          updatedAt: Math.max(existing.updatedAt, s.updatedAt),
          preview: s.preview || existing.preview,
        });
      }
    }

    return Array.from(byId.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 60);
  }

  private buildSnapshot(): WebviewStateSnapshot {
    const cwd = this.getWorkspaceCwd();
    return {
      connectionState: this.connectionState,
      errorMessage: this.errorMessage,
      sessionId: this.sessionId,
      sessionTitle: this.sessionTitle,
      cwd,
      workingState: this.workingState,
      settings: this.settings,
      availableModels: this.availableModels,
      mcpSummary: this.mcpSummary,
      tokenUsage: this.tokenUsage,
      queuedMessages: this.queuedMessages,
      items: this.items,
      pendingPermissions: this.pendingPermissions,
      pendingAskUsers: this.pendingAskUsers,
      slashCommands: this.slashCommands,
      sessions: this.getMergedSessions(cwd),
      activeEditor: this.activeEditor,
    };
  }

  private schedulePushState(): void {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.pushStateNow();
    }, 32);
  }

  private pushStateNow(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.postMessage({ type: 'state', payload: this.buildSnapshot() });
  }

  private postMessage(msg: ExtensionToWebviewMessage): void {
    void this.view?.webview.postMessage(msg);
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.css')
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;" />
  <title>Droid Sidebar</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    this.client?.stop();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
