import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface SubrepoMapping {
  remote: string;
  prefix: string;
  url: string;
}

export type SubrepoSyncState =
  | 'synced'
  | 'ahead'
  | 'behind'
  | 'diverged'
  | 'remote-missing'
  | 'unknown';

export interface SubrepoStatus extends SubrepoMapping {
  branch: string;
  state: SubrepoSyncState;
  stateLabel: string;
  remoteCommitHash?: string;
  remoteCommitAuthor?: string;
  remoteCommitDate?: string;
  remoteCommitSubject?: string;
  localTree?: string;
  remoteTree?: string;
}

export class SubrepoService {
  constructor(
    private readonly workspaceRoot: string,
    private readonly gitExecutable: string = 'git'
  ) {}

  private async runGit(args: string[], allowNonZero = false): Promise<string> {
    try {
      const { stdout } = await execFileAsync(
        this.gitExecutable || 'git',
        ['-c', 'core.quotepath=false', ...args],
        {
          cwd: this.workspaceRoot,
          maxBuffer: 20 * 1024 * 1024,
          windowsHide: true
        }
      );
      return stdout;
    } catch (err: unknown) {
      const error = err as { stdout?: string; stderr?: string; message?: string };
      if (allowNonZero && typeof error.stdout === 'string') {
        return error.stdout;
      }
      throw new Error((error.stderr || error.message || String(err)).trim());
    }
  }

  /**
   * Auto-detect sub-repository remotes mapped to top-level directories,
   * merged with optional user-configured mappings and excluding ignored remotes.
   */
  async detectSubrepos(
    configuredMappings: Record<string, string> = {},
    ignoredRemotes: string[] = []
  ): Promise<SubrepoMapping[]> {
    const ignoredSet = new Set(ignoredRemotes);
    const out = await this.runGit(['remote', '-v'], true);
    const remotes = new Map<string, string>();

    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
      if (!m) {
        continue;
      }
      const [, name, url, kind] = m;
      if (name === 'origin' || ignoredSet.has(name)) {
        continue;
      }
      if (kind === 'push' || !remotes.has(name)) {
        remotes.set(name, url);
      }
    }

    if (remotes.size === 0) {
      return [];
    }

    // List top-level directories in workspaceRoot (case-insensitive match on Windows)
    const topDirs = new Map<string, string>();
    try {
      for (const entry of fs.readdirSync(this.workspaceRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          topDirs.set(entry.name.toLowerCase(), entry.name);
        }
      }
    } catch {
      return [];
    }

    const result: SubrepoMapping[] = [];

    for (const [remote, url] of remotes.entries()) {
      // 1. Explicit user config takes priority
      if (configuredMappings[remote]) {
        const prefix = configuredMappings[remote].replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (fs.existsSync(path.join(this.workspaceRoot, prefix))) {
          result.push({ remote, prefix, url });
          continue;
        }
      }

      // 2. Auto-match repo name from URL (e.g. .../StoryDirector.git -> StoryDirector/)
      const repoNameMatch = url.replace(/\/+$/, '').match(/\/([^/]+?)(?:\.git)?$/);
      if (repoNameMatch) {
        const candidate = repoNameMatch[1];
        const matchedDir = topDirs.get(candidate.toLowerCase());
        if (matchedDir) {
          result.push({ remote, prefix: matchedDir, url });
          continue;
        }
      }

      // 3. Fallback: match remote name itself against a top-level folder
      const remoteDir = topDirs.get(remote.toLowerCase());
      if (remoteDir) {
        result.push({ remote, prefix: remoteDir, url });
      }
    }

    return result;
  }

  async listRemotes(): Promise<Array<{ name: string; url: string }>> {
    const out = await this.runGit(['remote', '-v'], true);
    const map = new Map<string, string>();
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
      if (!m) {
        continue;
      }
      const [, name, url, kind] = m;
      if (kind === 'push' || !map.has(name)) {
        map.set(name, url);
      }
    }
    return Array.from(map.entries()).map(([name, url]) => ({ name, url }));
  }

  listTopLevelDirs(): string[] {
    try {
      return fs
        .readdirSync(this.workspaceRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  async addRemote(name: string, url: string): Promise<void> {
    await this.runGit(['remote', 'add', name, url]);
  }

  async removeRemote(name: string): Promise<void> {
    await this.runGit(['remote', 'remove', name]);
  }

  /**
   * Mathematically verify whether the remote commit / tree is already included in HEAD.
   * Covers:
   *  0. Direct Git ancestry (`merge-base --is-ancestor remoteCommitHash HEAD`, e.g. after subtree merge)
   *  1. Sync commit message carrying an ancestor source hash
   *  2. Universal tree-hash check across recent ancestor commits touching <prefix>
   */
  private async isRemoteTreeInLocalHistory(
    headHash: string,
    remoteCommitHash: string,
    prefix: string,
    remoteTree: string,
    remoteSubject: string
  ): Promise<boolean> {
    // 0. Direct Git ancestry check (exact after `git merge -X subtree=...` or `git subtree pull`)
    if (remoteCommitHash) {
      try {
        await this.runGit(['merge-base', '--is-ancestor', remoteCommitHash, headHash]);
        return true;
      } catch {
        // not a direct ancestor; fall through to Sync & tree-hash checks
      }
    }

    // 1. Fast path: Sync commit message carrying source commit hash (with or without branch name)
    const syncMatch = (remoteSubject || '').match(/^Sync\s+.+\s+([0-9a-f]{7,40})$/i);
    if (syncMatch) {
      const prevSource = syncMatch[1];
      const prevTree = (await this.runGit(['rev-parse', `${prevSource}:${prefix}`], true)).trim();
      if (prevTree === remoteTree) {
        try {
          await this.runGit(['merge-base', '--is-ancestor', prevSource, headHash]);
          return true;
        } catch {
          // continue to full tree-history check
        }
      }
    }

    // 2. Universal tree-hash check across recent ancestor commits touching <prefix>
    const logOut = (
      await this.runGit(['log', '-n', '80', '--pretty=format:%H', headHash, '--', prefix], true)
    ).trim();
    if (!logOut) {
      return false;
    }
    const commits = logOut.split(/\r?\n/).filter(Boolean);
    if (commits.length === 0) {
      return false;
    }

    const specs = commits.map((h) => `${h}:${prefix}`);
    const treesOut = (await this.runGit(['rev-parse', ...specs], true)).trim();
    for (const line of treesOut.split(/\r?\n/)) {
      if (line.trim() === remoteTree) {
        return true;
      }
    }

    return false;
  }

  async getSubrepoStatuses(
    branch: string,
    configuredMappings: Record<string, string> = {},
    doFetch = false,
    ignoredRemotes: string[] = []
  ): Promise<SubrepoStatus[]> {
    const mappings = await this.detectSubrepos(configuredMappings, ignoredRemotes);
    if (mappings.length === 0) {
      return [];
    }

    const headHash = (await this.runGit(['rev-parse', 'HEAD'], true)).trim();
    const statuses: SubrepoStatus[] = [];

    for (const m of mappings) {
      if (doFetch) {
        try {
          await this.runGit(['fetch', '--no-tags', m.remote, `refs/heads/${branch}:refs/remotes/${m.remote}/${branch}`]);
        } catch {
          // Remote branch may not exist yet; continue to inspect
        }
      }

      const localTree = (await this.runGit(['rev-parse', `${headHash}:${m.prefix}`], true)).trim();
      const remoteRef = `refs/remotes/${m.remote}/${branch}`;
      const remoteCommitHash = (await this.runGit(['rev-parse', '--verify', remoteRef], true)).trim();

      if (!remoteCommitHash) {
        statuses.push({
          ...m,
          branch,
          state: 'remote-missing',
          stateLabel: `远端无 ${branch} 分支`,
          localTree
        });
        continue;
      }

      const remoteTree = (await this.runGit(['rev-parse', `${remoteCommitHash}^{tree}`], true)).trim();
      const metaRaw = (
        await this.runGit(['log', '-1', '--pretty=format:%h%x09%an%x09%ar%x09%s', remoteCommitHash], true)
      ).trim();
      const [shortHash, author, date, subject] = metaRaw.split('\t');

      let state: SubrepoSyncState = 'unknown';
      let stateLabel = '状态未知';

      if (localTree && remoteTree && localTree === remoteTree) {
        state = 'synced';
        stateLabel = '已一致';
      } else {
        const remoteInHistory = await this.isRemoteTreeInLocalHistory(
          headHash,
          remoteCommitHash,
          m.prefix,
          remoteTree,
          subject || ''
        );
        if (remoteInHistory) {
          state = 'ahead';
          stateLabel = '本地有新改动，待推送';
        } else {
          state = 'behind';
          stateLabel = '协作者有新提交，需拉取';
        }
      }

      statuses.push({
        ...m,
        branch,
        state,
        stateLabel,
        remoteCommitHash: shortHash || remoteCommitHash.slice(0, 7),
        remoteCommitAuthor: author || '',
        remoteCommitDate: date || '',
        remoteCommitSubject: subject || '',
        localTree,
        remoteTree
      });
    }

    return statuses;
  }

  /**
   * Pull collaborator commits from a sub-repository into its mapped subdirectory.
   */
  async pullSubrepo(remote: string, prefix: string, branch: string): Promise<void> {
    // Ensure working tree is clean before subtree merge
    const dirty = (await this.runGit(['status', '--porcelain=v1'])).trim();
    if (dirty) {
      throw new Error('当前工作区有未提交更改，请先提交或回滚后再拉取子仓代码');
    }

    await this.runGit(['fetch', '--no-tags', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);

    try {
      await this.runGit([
        'subtree',
        'pull',
        `--prefix=${prefix}`,
        remote,
        branch,
        '--squash',
        '-m',
        `Sync pull ${prefix} from ${remote}/${branch}`
      ]);
    } catch (subtreeErr: unknown) {
      // Fallback for repos whose subtree history was created via commit-tree snapshots
      const msg = subtreeErr instanceof Error ? subtreeErr.message : String(subtreeErr);
      if (msg.toLowerCase().includes('conflict')) {
        throw subtreeErr;
      }
      await this.runGit([
        'merge',
        '-X',
        `subtree=${prefix}`,
        '--allow-unrelated-histories',
        '-m',
        `Sync pull ${prefix} from ${remote}/${branch}`,
        `refs/remotes/${remote}/${branch}`
      ]);
    }
  }

  /**
   * Push the subdirectory tree of current HEAD to the sub-repository branch.
   * Uses fast, safe commit-tree snapshot sync (compatible with push-internal-dev.ps1)
   * and refuses to overwrite unmerged collaborator commits.
   */
  async pushSubrepo(
    remote: string,
    prefix: string,
    branch: string,
    mode: 'commit-tree' | 'subtree' = 'commit-tree'
  ): Promise<string> {
    const repoName = path.basename(this.workspaceRoot);
    const headHash = (await this.runGit(['rev-parse', '--verify', 'HEAD'])).trim();
    const localTree = (await this.runGit(['rev-parse', `${headHash}:${prefix}`])).trim();

    if (mode === 'subtree') {
      await this.runGit(['subtree', 'push', `--prefix=${prefix}`, remote, branch]);
      return `已通过 git subtree 推送 ${prefix} 到 ${remote}/${branch}`;
    }

    // Fetch remote branch first to avoid blind overwrite
    let remoteBase = '';
    try {
      await this.runGit(['fetch', '--no-tags', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
      remoteBase = (await this.runGit(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}`])).trim();
    } catch {
      remoteBase = '';
    }

    if (remoteBase) {
      const remoteTree = (await this.runGit(['rev-parse', `${remoteBase}^{tree}`])).trim();
      if (remoteTree === localTree) {
        return `${prefix} 与 ${remote}/${branch} 已完全一致，无需推送`;
      }

      // Verify remote commit/tree is already included in HEAD (prevents overwriting unseen collaborator commits)
      const subject = (await this.runGit(['log', '-1', '--format=%s', remoteBase])).trim();
      const remoteInHistory = await this.isRemoteTreeInLocalHistory(headHash, remoteBase, prefix, remoteTree, subject);
      if (!remoteInHistory) {
        throw new Error(
          `${remote}/${branch} 有尚未合入当前分支的远端提交（"${subject}"），为防止覆盖他人代码，请先点击「拉取合并」后再推送`
        );
      }

      const newCommit = (
        await this.runGit([
          'commit-tree',
          localTree,
          '-p',
          remoteBase,
          '-m',
          `Sync ${prefix} from ${repoName} ${headHash}`
        ])
      ).trim();

      await this.runGit(['push', remote, `${newCommit}:refs/heads/${branch}`]);
      return `已同步推送 ${prefix} → ${remote}/${branch} (${newCommit.slice(0, 7)})`;
    }

    // Remote branch does not exist yet: create initial tree commit and push
    const initialCommit = (
      await this.runGit([
        'commit-tree',
        localTree,
        '-m',
        `Sync ${prefix} from ${repoName} ${headHash}`
      ])
    ).trim();
    await this.runGit(['push', remote, `${initialCommit}:refs/heads/${branch}`]);
    return `已在 ${remote} 创建并推送分支 ${branch} (${initialCommit.slice(0, 7)})`;
  }
}
