export interface DroidModelInfo {
  id: string;
  modelId: string;
  modelProvider: string;
  displayName: string;
  shortDisplayName: string;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort: string;
  deprecated?: boolean;
  isCustom?: boolean;
  tokenMultiplier?: number;
}

export interface DroidSessionSettings {
  modelId?: string;
  reasoningEffort?: string;
  autonomyMode?: string;
  autonomyLevel?: string;
  interactionMode?: string;
  availableAutonomyLevels?: string[];
}

export interface DroidTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  thinkingTokens?: number;
  factoryCredits?: number;
}

export interface DroidMcpSummary {
  total: number;
  connected: number;
  connecting: number;
  failed: number;
  disabled: number;
}

export interface AttachedContext {
  id: string;
  type: 'file' | 'selection' | 'session';
  label: string;
  filePath: string;
  relativePath: string;
  sessionId?: string;
  startLine?: number;
  endLine?: number;
  content?: string;
}

export interface FileSearchResultItem {
  label: string;
  relativePath: string;
  filePath: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  group: 'builtin' | 'command' | 'custom_skill' | 'builtin_skill';
  filePath?: string;
  location?: string;
  /** 'run' executes immediately on select; 'insert' fills '/name ' into composer */
  action: 'run' | 'insert';
}

export type CommandModalData =
  | {
      kind: 'skills';
      title: string;
      skills: SlashCommandItem[];
    }
  | {
      kind: 'models';
      title: string;
      currentModelId?: string;
      models: DroidModelInfo[];
    }
  | {
      kind: 'mcp';
      title: string;
      servers: Array<{ name: string; status: string; detail?: string }>;
    }
  | {
      kind: 'status';
      title: string;
      rows: Array<{ label: string; value: string; mono?: boolean }>;
    }
  | {
      kind: 'limits';
      title: string;
      rows: Array<{ label: string; value: string; mono?: boolean }>;
      note: string;
      billingUrl: string;
    }
  | {
      kind: 'cli_output';
      title: string;
      command: string;
      loading?: boolean;
      output: string;
      isError?: boolean;
    }
  | {
      kind: 'help';
      title: string;
      commands: SlashCommandItem[];
      skillCount: number;
    };

export interface ImageAttachment {
  id: string;
  name: string;
  mediaType: string;
  data: string; // raw base64 without data: prefix
}

export type TimelineItem =
  | {
      kind: 'user';
      id: string;
      text: string;
      images?: ImageAttachment[];
      createdAt: number;
    }
  | {
      kind: 'assistant';
      id: string;
      text: string;
      thinking?: string;
      isThinkingStreaming?: boolean;
      isStreaming?: boolean;
      createdAt: number;
      modelId?: string;
    }
  | {
      kind: 'tool';
      id: string;
      outerToolUseId?: string;
      name: string;
      status: 'running' | 'completed' | 'error';
      summary: string;
      input: Record<string, unknown>;
      output?: string;
      exitCode?: number;
      filePath?: string;
      createdAt: number;
    }
  | {
      kind: 'notice';
      id: string;
      text: string;
      tone: 'info' | 'warning' | 'error' | 'compaction';
      createdAt: number;
    };

export interface PermissionRequestItem {
  rpcId: string;
  toolName: string;
  title: string;
  detail: string;
  options: Array<{
    value: string;
    label: string;
    tone: 'primary' | 'secondary' | 'danger';
  }>;
  rawParams: Record<string, unknown>;
}

export interface AskUserQuestion {
  index: number;
  topic: string;
  question: string;
  options: string[];
  optionDescriptions?: string[];
  multiSelect?: boolean;
}

export interface AskUserRequestItem {
  rpcId: string;
  toolCallId?: string;
  questions: AskUserQuestion[];
}

export interface AskUserAnswer {
  index: number;
  topic: string;
  question: string;
  answer: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  preview?: string;
}

export interface ActiveEditorInfo {
  filePath: string;
  relativePath: string;
  fileName: string;
  selection?: {
    startLine: number;
    endLine: number;
    text: string;
  };
}

export interface WebviewStateSnapshot {
  connectionState: 'disconnected' | 'connecting' | 'ready' | 'error';
  errorMessage?: string;
  sessionId?: string;
  sessionTitle: string;
  cwd: string;
  workingState: string;
  settings: DroidSessionSettings;
  availableModels: DroidModelInfo[];
  mcpSummary?: DroidMcpSummary;
  tokenUsage?: DroidTokenUsage;
  queuedMessages: Array<{ id?: string; text: string }>;
  items: TimelineItem[];
  pendingPermissions: PermissionRequestItem[];
  pendingAskUsers: AskUserRequestItem[];
  slashCommands: SlashCommandItem[];
  sessions: SessionSummary[];
  activeEditor?: ActiveEditorInfo;
}

export type ExtensionToWebviewMessage =
  | { type: 'state'; payload: WebviewStateSnapshot }
  | { type: 'attachContext'; payload: AttachedContext }
  | { type: 'attachImages'; payload: ImageAttachment[] }
  | { type: 'fileSearchResults'; query: string; files: FileSearchResultItem[] }
  | { type: 'showModal'; payload: CommandModalData }
  | { type: 'openHistory' }
  | { type: 'focusInput' };

export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'sendMessage'; text: string; attachments?: AttachedContext[]; images?: ImageAttachment[] }
  | { type: 'steerMessage'; text: string; attachments?: AttachedContext[]; images?: ImageAttachment[] }
  | { type: 'runSlashCommand'; name: string; args?: string }
  | { type: 'refreshSlashCommands' }
  | { type: 'openDroidTerminal'; initialCommand?: string }
  | { type: 'openExternalUrl'; url: string }
  | { type: 'promoteQueued'; text: string }
  | { type: 'interrupt' }
  | { type: 'newSession' }
  | { type: 'loadSession'; sessionId: string }
  | { type: 'deleteSession'; sessionId: string }
  | { type: 'updateSettings'; patch: { modelId?: string; reasoningEffort?: string; autonomyLevel?: string } }
  | { type: 'respondPermission'; rpcId: string; selectedOption: string }
  | { type: 'respondAskUser'; rpcId: string; cancelled: boolean; answers: AskUserAnswer[] }
  | { type: 'openFile'; filePath: string; line?: number }
  | { type: 'openDiff'; filePath: string }
  | { type: 'pickFiles' }
  | { type: 'pickImages' }
  | { type: 'searchFiles'; query: string }
  | { type: 'openSettings' }
  | { type: 'refreshSessions' }
  | { type: 'restart' };
