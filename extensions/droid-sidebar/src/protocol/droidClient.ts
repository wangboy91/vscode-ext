import { ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface, Interface as ReadlineInterface } from 'node:readline';
import { DroidModelInfo, DroidSessionSettings } from './types';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface InitializeSessionResult {
  sessionId: string;
  settings: DroidSessionSettings;
  availableModels: DroidModelInfo[];
  session?: {
    messages?: unknown[];
  };
}

export class DroidClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: ReadlineInterface | null = null;
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private disposed = false;

  constructor(private readonly executablePath: string) {
    super();
  }

  private resolveExecutable(): string {
    const raw = (this.executablePath || 'droid').trim();
    const home = os.homedir();

    // Expand leading ~ for user-configured paths
    if (raw !== 'droid') {
      if (raw.startsWith('~/') || raw.startsWith('~\\')) {
        return path.join(home, raw.slice(2));
      }
      return raw;
    }

    const candidates: string[] = [];
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      candidates.push(
        path.join(home, 'bin', 'droid.exe'),
        path.join(home, '.local', 'bin', 'droid.exe'),
        path.join(home, '.factory', 'bin', 'droid.exe'),
        path.join(home, '.bun', 'bin', 'droid.exe'),
        path.join(home, 'scoop', 'shims', 'droid.exe'),
        path.join(localAppData, 'Programs', 'droid', 'droid.exe'),
        path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'droid.exe'),
        path.join(appData, 'npm', 'droid.cmd'),
        path.join(home, 'bin', 'droid.cmd')
      );
    } else {
      candidates.push(
        path.join(home, '.local', 'bin', 'droid'),
        path.join(home, 'bin', 'droid'),
        path.join(home, '.factory', 'bin', 'droid'),
        path.join(home, '.bun', 'bin', 'droid'),
        path.join(home, '.npm-global', 'bin', 'droid'),
        path.join(home, '.volta', 'bin', 'droid'),
        path.join(home, '.asdf', 'shims', 'droid'),
        path.join(home, '.local', 'share', 'mise', 'shims', 'droid'),
        '/opt/homebrew/bin/droid',
        '/usr/local/bin/droid',
        '/home/linuxbrew/.linuxbrew/bin/droid',
        '/usr/bin/droid'
      );
    }

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    // Dynamic lookup via system PATH / login shell (handles nvm, fnm, homebrew, zshrc, custom PATHs)
    try {
      if (process.platform === 'win32') {
        const out = execFileSync('where.exe', ['droid'], {
          encoding: 'utf8',
          timeout: 2500,
          windowsHide: true,
        });
        const lines = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        // Prefer .exe over .cmd/.bat
        const preferred =
          lines.find((l) => l.toLowerCase().endsWith('.exe')) ||
          lines.find((l) => l.toLowerCase().endsWith('.cmd')) ||
          lines[0];
        if (preferred && fs.existsSync(preferred)) {
          return preferred;
        }
      } else {
        const shells = Array.from(
          new Set([process.env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'].filter(Boolean) as string[])
        );
        for (const shell of shells) {
          if (!fs.existsSync(shell)) continue;
          for (const flags of [['-ilc', 'command -v droid'], ['-lc', 'command -v droid']]) {
            try {
              const out = execFileSync(shell, flags, {
                encoding: 'utf8',
                timeout: 2500,
                stdio: ['ignore', 'pipe', 'ignore'],
              }).trim();
              const found = out
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l.startsWith('/'))
                .pop();
              if (found && fs.existsSync(found)) {
                return found;
              }
            } catch {
              // try next flag/shell
            }
          }
        }
      }
    } catch {
      // Fall through to bare 'droid'
    }

    return raw;
  }

  public getResolvedExecutable(): string {
    return this.resolveExecutable();
  }

  public isRunning(): boolean {
    return this.proc !== null && !this.proc.killed && this.proc.exitCode === null;
  }

  public async spawnAndStart(
    cwd: string,
    options?: {
      resumeSessionId?: string;
      autonomyLevel?: string;
      modelId?: string;
      reasoningEffort?: string;
    }
  ): Promise<InitializeSessionResult> {
    this.stop();
    this.disposed = false;

    const exe = this.resolveExecutable();
    const args = [
      'exec',
      '--input-format',
      'stream-jsonrpc',
      '--output-format',
      'stream-jsonrpc',
    ];

    const needsShell =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);

    const exeDir = path.isAbsolute(exe) ? path.dirname(exe) : '';
    const currentPath = process.env.PATH || '';
    const mergedPath =
      exeDir && !currentPath.includes(exeDir)
        ? `${exeDir}${path.delimiter}${currentPath}`
        : currentPath;

    const proc = spawn(exe, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: mergedPath,
        FORCE_COLOR: '0',
      },
      shell: needsShell,
      windowsHide: true,
    });

    this.proc = proc;

    proc.on('error', (err) => {
      const msg =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? `未找到 Droid CLI（尝试执行: ${exe}）。请先安装 Factory Droid CLI 或在设置 droidSidebar.executablePath 中指定路径。`
          : `启动 Droid 进程失败: ${err.message}`;
      this.rejectAllPending(new Error(msg));
      this.emit('error', new Error(msg));
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.emit('stderr', text);
      }
    });

    proc.on('exit', (code, signal) => {
      this.proc = null;
      this.rl?.close();
      this.rl = null;
      this.rejectAllPending(new Error(`Droid 进程已退出 (code=${code}, signal=${signal})`));
      if (!this.disposed) {
        this.emit('exit', { code, signal });
      }
    });

    this.rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this.handleLine(line));

    const machineId = `vscode-${os.hostname()}`;

    let result: InitializeSessionResult;
    if (options?.resumeSessionId) {
      try {
        result = (await this.sendRequest(
          'droid.load_session',
          {
            sessionId: options.resumeSessionId,
            machineId,
            cwd,
          },
          30000
        )) as InitializeSessionResult;
      } catch {
        // Fallback to initializing a fresh session if load_session fails
        result = (await this.sendRequest(
          'droid.initialize_session',
          {
            machineId,
            cwd,
            ...(options?.modelId ? { modelId: options.modelId } : {}),
            ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          },
          30000
        )) as InitializeSessionResult;
      }
    } else {
      result = (await this.sendRequest(
        'droid.initialize_session',
        {
          machineId,
          cwd,
          ...(options?.modelId ? { modelId: options.modelId } : {}),
          ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        },
        30000
      )) as InitializeSessionResult;
    }

    if (options?.autonomyLevel && !options?.resumeSessionId) {
      await this.updateSettings({ autonomyLevel: options.autonomyLevel }).catch(() => {
        // Non-fatal if autonomy update fails
      });
    }

    return result;
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) {
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'response' && typeof msg.id === 'string') {
      const entry = this.pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          const errObj = msg.error as { message?: string };
          entry.reject(new Error(errObj.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.type === 'notification') {
      const params = msg.params as { notification?: Record<string, unknown> } | undefined;
      if (params?.notification) {
        this.emit('notification', params.notification);
      }
      return;
    }

    if (msg.type === 'request' && typeof msg.id === 'string') {
      this.emit('serverRequest', {
        id: msg.id,
        method: String(msg.method || ''),
        params: (msg.params as Record<string, unknown>) || {},
      });
    }
  }

  public sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 20000
  ): Promise<unknown> {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error('Droid 进程未运行'));
    }

    const id = String(this.nextId++);
    const payload = {
      jsonrpc: '2.0',
      type: 'request',
      id,
      factoryApiVersion: '1.0.0',
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Droid RPC 请求超时: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public sendResponse(id: string, result: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) {
      return;
    }
    const payload = {
      jsonrpc: '2.0',
      type: 'response',
      id,
      factoryApiVersion: '1.0.0',
      result,
    };
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  public async addUserMessage(
    text: string,
    images?: Array<{ type: 'base64'; data: string; mediaType: string }>
  ): Promise<void> {
    const params: Record<string, unknown> = { text };
    if (images && images.length > 0) {
      params.images = images;
    }
    await this.sendRequest('droid.add_user_message', params);
  }

  public async updateSettings(patch: {
    modelId?: string;
    reasoningEffort?: string;
    autonomyLevel?: string;
  }): Promise<void> {
    const params: Record<string, unknown> = {};
    if (patch.modelId !== undefined) {
      params.modelId = patch.modelId;
    }
    if (patch.reasoningEffort !== undefined) {
      params.reasoningEffort = patch.reasoningEffort;
    }
    if (patch.autonomyLevel !== undefined) {
      params.autonomyLevel = patch.autonomyLevel;
      params.autonomyMode =
        patch.autonomyLevel === 'off' ? 'normal' : `auto-${patch.autonomyLevel}`;
      params.interactionMode = patch.autonomyLevel === 'off' ? 'normal' : 'auto';
    }
    await this.sendRequest('droid.update_session_settings', params);
  }

  public async interrupt(): Promise<void> {
    await this.sendRequest('droid.interrupt_session', {});
  }

  public async listSkills(): Promise<Array<Record<string, unknown>>> {
    try {
      const res = (await this.sendRequest('droid.list_skills', {}, 10000)) as {
        skills?: Array<Record<string, unknown>>;
      };
      return Array.isArray(res?.skills) ? res.skills : [];
    } catch {
      return [];
    }
  }

  public async listCommands(): Promise<Array<Record<string, unknown>>> {
    try {
      const res = (await this.sendRequest('droid.list_commands', {}, 10000)) as {
        commands?: Array<Record<string, unknown>>;
      };
      return Array.isArray(res?.commands) ? res.commands : [];
    } catch {
      return [];
    }
  }

  public async listMcpServers(): Promise<{
    servers: Array<Record<string, unknown>>;
    summary?: Record<string, number>;
  }> {
    try {
      const res = (await this.sendRequest('droid.list_mcp_servers', {}, 10000)) as {
        servers?: Array<Record<string, unknown>>;
        summary?: Record<string, number>;
      };
      return {
        servers: Array.isArray(res?.servers) ? res.servers : [],
        summary: res?.summary,
      };
    } catch {
      return { servers: [] };
    }
  }

  public async compactSession(): Promise<unknown> {
    return this.sendRequest('droid.compact_session', {}, 60000);
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  public stop(): void {
    this.disposed = true;
    this.rejectAllPending(new Error('Droid 会话已关闭'));
    this.rl?.close();
    this.rl = null;
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // ignore
      }
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}
