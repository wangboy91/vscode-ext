import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface GitFileStatus {
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  originalPath?: string;
}

export interface GitBranchInfo {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  upstream?: string;
  commitHash: string;
  commitDate: string;
  subject: string;
}

export interface DiffFileEntry {
  path: string;
  status: 'M' | 'A' | 'D' | 'R';
  oldPath?: string;
  /** Optional path inside targetRef when comparing a monorepo subdirectory against a subtree remote branch */
  targetPath?: string;
}

export interface GitCommitSummary {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

export interface GitLogEntry {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  subject: string;
  refs: string[];
}

export interface BranchCompareResult {
  currentBranch: string;
  targetBranch: string;
  onlyInTarget: GitCommitSummary[];
  onlyInCurrent: GitCommitSummary[];
  diffFiles: DiffFileEntry[];
}

export interface ThreeWayContent {
  filePath: string;
  base: string;
  ours: string;
  theirs: string;
  working: string;
  oursLabel: string;
  theirsLabel: string;
  oursDeleted: boolean;
  theirsDeleted: boolean;
  conflictType: 'modify-modify' | 'delete-modify' | 'modify-delete' | 'delete-delete';
}

export class GitService {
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
      const msg = (error.stderr || error.message || String(err)).trim();
      throw new Error(msg);
    }
  }

  async isGitRepo(): Promise<boolean> {
    try {
      const out = await this.runGit(['rev-parse', '--is-inside-work-tree']);
      return out.trim() === 'true';
    } catch {
      return false;
    }
  }

  async getRepoRoot(): Promise<string> {
    const out = await this.runGit(['rev-parse', '--show-toplevel']);
    return out.trim();
  }

  async getCurrentBranch(): Promise<string> {
    try {
      const out = await this.runGit(['symbolic-ref', '--short', 'HEAD']);
      return out.trim();
    } catch {
      try {
        const hash = await this.runGit(['rev-parse', '--short', 'HEAD']);
        return `HEAD (${hash.trim()})`;
      } catch {
        return 'HEAD';
      }
    }
  }

  async getStatus(): Promise<GitFileStatus[]> {
    const out = await this.runGit(['status', '--porcelain=v1', '-uall']);
    const files: GitFileStatus[] = [];
    const lines = out.split(/\r?\n/).filter((l) => l.length >= 3);

    for (const line of lines) {
      const x = line[0];
      const y = line[1];
      let filePath = line.slice(3);
      let originalPath: string | undefined;

      if (filePath.includes(' -> ')) {
        const parts = filePath.split(' -> ');
        originalPath = unquoteGitPath(parts[0]);
        filePath = unquoteGitPath(parts[1]);
      } else {
        filePath = unquoteGitPath(filePath);
      }

      const unmergedCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
      let status: GitFileStatus['status'] = 'modified';
      if (unmergedCodes.has(`${x}${y}`)) {
        status = 'conflicted';
      } else if (x === '?' && y === '?') {
        status = 'untracked';
      } else if (x === 'A' || y === 'A') {
        status = 'added';
      } else if (x === 'D' || y === 'D') {
        status = 'deleted';
      } else if (x === 'R' || y === 'R') {
        status = 'renamed';
      }

      files.push({
        path: filePath.replace(/\\/g, '/'),
        indexStatus: x,
        workTreeStatus: y,
        status,
        originalPath
      });
    }

    return files;
  }

  async getBranches(): Promise<GitBranchInfo[]> {
    const fmt = '%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(objectname:short)%09%(committerdate:relative)%09%(contents:subject)';
    const localOut = await this.runGit(['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/heads']);
    const remoteOut = await this.runGit(['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/remotes']);

    const parseLines = (raw: string, isRemote: boolean): GitBranchInfo[] => {
      return raw
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((line) => {
          const [name, head, upstream, commitHash, commitDate, subject] = line.split('\t');
          return {
            name: name || '',
            isCurrent: head === '*',
            isRemote,
            upstream: upstream || undefined,
            commitHash: commitHash || '',
            commitDate: commitDate || '',
            subject: subject || ''
          };
        })
        .filter((b) => !b.name.endsWith('/HEAD') && (!isRemote || b.name.includes('/')));
    };

    return [...parseLines(localOut, false), ...parseLines(remoteOut, true)];
  }

  async getRecentCommitMessages(limit = 15): Promise<string[]> {
    try {
      const out = await this.runGit(['log', `-n`, String(limit), '--pretty=format:%s']);
      return out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } catch {
      return [];
    }
  }

  async getLastCommitMessage(): Promise<string> {
    try {
      const out = await this.runGit(['log', '-1', '--pretty=%B']);
      return out.trim();
    } catch {
      return '';
    }
  }

  async commitFiles(files: string[], message: string, amend: boolean, pushAfter: boolean): Promise<void> {
    if (!message.trim()) {
      throw new Error('提交消息不能为空');
    }
    if (files.length === 0 && !amend) {
      throw new Error('请至少勾选一个要提交的文件');
    }

    // Reset staging area first so only checked files are committed (JetBrains checkbox semantics)
    try {
      await this.runGit(['reset', 'HEAD', '--']);
    } catch {
      // Initial commit may not have HEAD yet; ignore
    }

    if (files.length > 0) {
      await this.runGit(['add', '-A', '--', ...files]);
    }

    const commitArgs = ['commit', '-m', message];
    if (amend) {
      commitArgs.push('--amend');
    }
    await this.runGit(commitArgs);

    if (pushAfter) {
      await this.push();
    }
  }

  async revertFiles(files: string[]): Promise<void> {
    if (files.length === 0) {
      return;
    }
    const statusList = await this.getStatus();
    const statusMap = new Map(statusList.map((s) => [s.path, s]));

    const tracked: string[] = [];
    const untracked: string[] = [];

    for (const f of files) {
      const info = statusMap.get(f);
      if (info?.status === 'untracked') {
        untracked.push(f);
      } else {
        tracked.push(f);
      }
    }

    if (tracked.length > 0) {
      try {
        await this.runGit(['checkout', 'HEAD', '--', ...tracked]);
      } catch {
        await this.runGit(['restore', '--staged', '--worktree', '--', ...tracked]);
      }
    }

    for (const f of untracked) {
      const fullPath = path.join(this.workspaceRoot, f);
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      }
    }
  }

  async checkoutBranch(branchName: string, isRemote = false): Promise<void> {
    if (isRemote) {
      const localName = branchName.replace(/^[^/]+\//, '');
      try {
        await this.runGit(['checkout', localName]);
      } catch {
        await this.runGit(['checkout', '-b', localName, '--track', branchName]);
      }
    } else {
      await this.runGit(['checkout', branchName]);
    }
  }

  /**
   * JetBrains-style Smart Checkout: stash local changes (including untracked),
   * switch branch, then pop stash onto the target branch (preserving conflicts for 3-way merge).
   */
  async smartCheckoutBranch(branchName: string, isRemote = false): Promise<{ hadConflict: boolean }> {
    await this.runGit(['stash', 'push', '-u', '-m', `Git-JetStyle Smart Checkout -> ${branchName}`]);
    try {
      await this.checkoutBranch(branchName, isRemote);
    } catch (checkoutErr) {
      // Restore stash if checkout itself failed so local changes are never stranded
      try {
        await this.runGit(['stash', 'pop']);
      } catch {
        // ignore
      }
      throw checkoutErr;
    }

    try {
      await this.runGit(['stash', 'pop']);
      return { hadConflict: false };
    } catch (popErr: unknown) {
      const msg = popErr instanceof Error ? popErr.message : String(popErr);
      if (msg.toLowerCase().includes('conflict') || msg.toLowerCase().includes('unmerged')) {
        return { hadConflict: true };
      }
      throw popErr;
    }
  }

  async forceCheckoutBranch(branchName: string, isRemote = false): Promise<void> {
    if (isRemote) {
      const localName = branchName.replace(/^[^/]+\//, '');
      try {
        await this.runGit(['checkout', '-f', localName]);
      } catch {
        await this.runGit(['checkout', '-f', '-b', localName, '--track', branchName]);
      }
    } else {
      await this.runGit(['checkout', '-f', branchName]);
    }
  }

  async createBranch(newBranchName: string, startPoint?: string): Promise<void> {
    const args = ['checkout', '-b', newBranchName];
    if (startPoint) {
      args.push(startPoint);
    }
    await this.runGit(args);
  }

  async mergeBranch(branchName: string): Promise<string> {
    return this.runGit(['merge', branchName]);
  }

  async rebaseBranch(targetBranch: string): Promise<string> {
    return this.runGit(['rebase', targetBranch]);
  }

  async deleteBranch(branchName: string, force = false): Promise<void> {
    await this.runGit(['branch', force ? '-D' : '-d', branchName]);
  }

  async deleteRemoteBranch(remoteBranchName: string): Promise<void> {
    const slashIdx = remoteBranchName.indexOf('/');
    if (slashIdx <= 0) {
      throw new Error(`无法解析远程分支名称: ${remoteBranchName}`);
    }
    const remote = remoteBranchName.slice(0, slashIdx);
    const branch = remoteBranchName.slice(slashIdx + 1);
    await this.runGit(['push', remote, '--delete', branch]);
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.runGit(['branch', '-m', oldName, newName]);
  }

  async checkoutAndRebase(branchName: string, ontoBranch: string, isRemote = false): Promise<string> {
    await this.checkoutBranch(branchName, isRemote);
    return this.rebaseBranch(ontoBranch);
  }

  async checkoutAndUpdate(branchName: string, isRemote = false): Promise<string> {
    await this.checkoutBranch(branchName, isRemote);
    return this.pull();
  }

  async updateBranch(branchName: string, isCurrent: boolean, upstream?: string): Promise<string> {
    if (isCurrent) {
      return this.pull();
    }
    if (!upstream) {
      throw new Error(`分支 '${branchName}' 未关联远程上游分支，无法直接更新`);
    }
    const slashIdx = upstream.indexOf('/');
    const remote = slashIdx > 0 ? upstream.slice(0, slashIdx) : 'origin';
    const remoteRef = slashIdx > 0 ? upstream.slice(slashIdx + 1) : upstream;
    return this.runGit(['fetch', remote, `${remoteRef}:${branchName}`]);
  }

  async createWorktree(branchName: string, targetDir: string): Promise<string> {
    return this.runGit(['worktree', 'add', targetDir, branchName]);
  }

  async checkoutRevision(ref: string): Promise<void> {
    await this.runGit(['checkout', ref]);
  }

  async cherryPick(commitHash: string): Promise<string> {
    return this.runGit(['cherry-pick', commitHash]);
  }

  async resetBranch(commitHash: string, mode: 'soft' | 'mixed' | 'hard'): Promise<string> {
    return this.runGit(['reset', `--${mode}`, commitHash]);
  }

  async revertCommit(commitHash: string): Promise<string> {
    return this.runGit(['revert', '--no-edit', commitHash]);
  }

  async createTag(tagName: string, commitHash: string): Promise<string> {
    return this.runGit(['tag', tagName, commitHash]);
  }

  async getTags(): Promise<string[]> {
    try {
      const out = await this.runGit(['tag', '--sort=-creatordate'], true);
      return out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async getCommitLog(options: { branch?: string; query?: string; limit?: number; filePath?: string } = {}): Promise<GitLogEntry[]> {
    const limit = options.limit || 120;
    const args = [
      'log',
      `--max-count=${limit}`,
      '--date=format:%Y/%m/%d %H:%M',
      '--pretty=format:%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%D'
    ];

    if (options.branch && options.branch !== '__ALL__') {
      args.push(options.branch);
    } else {
      args.push('--all');
    }

    if (options.filePath && options.filePath.trim()) {
      args.push('--', options.filePath.replace(/\\/g, '/'));
    }

    const out = await this.runGit(args, true);
    const q = (options.query || '').trim().toLowerCase();
    const entries: GitLogEntry[] = [];

    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      const parts = line.split('\x1f');
      if (parts.length < 7) {
        continue;
      }
      const [hash, shortHash, parentsRaw, author, email, date, subject, refsRaw] = parts;
      const refs = (refsRaw || '')
        .split(',')
        .map((r) => r.trim())
        .filter((r) => r.length > 0);

      if (q) {
        const hay = `${hash} ${shortHash} ${author} ${subject} ${refs.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) {
          continue;
        }
      }

      entries.push({
        hash,
        shortHash,
        parents: (parentsRaw || '').split(' ').filter(Boolean),
        author: author || '',
        email: email || '',
        date: date || '',
        subject: subject || '',
        refs
      });
    }

    return entries;
  }

  async getCommitDetails(commitHash: string): Promise<{ files: DiffFileEntry[]; body: string; parentHash: string }> {
    const [filesRaw, bodyRaw, parentRaw] = await Promise.all([
      this.runGit(['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', commitHash], true),
      this.runGit(['log', '-1', '--pretty=%B', commitHash], true),
      this.runGit(['rev-parse', '--verify', `${commitHash}^`], true)
    ]);

    const files: DiffFileEntry[] = [];
    for (const line of filesRaw.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      const parts = line.split('\t');
      const code = (parts[0] || 'M')[0] as 'M' | 'A' | 'D' | 'R';
      if (code === 'R' && parts.length >= 3) {
        files.push({
          status: 'R',
          oldPath: unquoteGitPath(parts[1]).replace(/\\/g, '/'),
          path: unquoteGitPath(parts[2]).replace(/\\/g, '/')
        });
      } else if (parts.length >= 2) {
        files.push({
          status: code,
          path: unquoteGitPath(parts[1]).replace(/\\/g, '/')
        });
      }
    }

    return {
      files,
      body: bodyRaw.trim(),
      parentHash: parentRaw.trim()
    };
  }

  async compareBranches(currentBranch: string, targetBranch: string): Promise<BranchCompareResult> {
    const fmt = '%h%x09%an%x09%ar%x09%s';
    const parseCommits = (raw: string): GitCommitSummary[] =>
      raw
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((line) => {
          const [hash, author, date, subject] = line.split('\t');
          return {
            hash: hash || '',
            author: author || '',
            date: date || '',
            subject: subject || ''
          };
        });

    const [inTargetRaw, inCurrentRaw, diffFilesRaw] = await Promise.all([
      this.runGit(['log', `--pretty=format:${fmt}`, `${currentBranch}..${targetBranch}`], true),
      this.runGit(['log', `--pretty=format:${fmt}`, `${targetBranch}..${currentBranch}`], true),
      this.runGit(['diff', '--name-status', `${currentBranch}...${targetBranch}`], true)
    ]);

    const diffFiles: DiffFileEntry[] = [];
    for (const line of diffFilesRaw.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      const parts = line.split('\t');
      const code = (parts[0] || 'M')[0] as 'M' | 'A' | 'D' | 'R';
      if (code === 'R' && parts.length >= 3) {
        diffFiles.push({ status: 'R', oldPath: parts[1].replace(/\\/g, '/'), path: parts[2].replace(/\\/g, '/') });
      } else if (parts.length >= 2) {
        diffFiles.push({ status: code, path: parts[1].replace(/\\/g, '/') });
      }
    }

    return {
      currentBranch,
      targetBranch,
      onlyInTarget: parseCommits(inTargetRaw),
      onlyInCurrent: parseCommits(inCurrentRaw),
      diffFiles
    };
  }

  async fetch(): Promise<void> {
    await this.runGit(['fetch', '--all', '--prune']);
  }

  async pull(): Promise<string> {
    return this.runGit(['pull']);
  }

  async push(branchName?: string): Promise<string> {
    if (branchName) {
      return this.runGit(['push', '-u', 'origin', branchName]);
    }
    try {
      return await this.runGit(['push']);
    } catch {
      const current = await this.getCurrentBranch();
      return this.runGit(['push', '-u', 'origin', current]);
    }
  }

  async sync(): Promise<void> {
    await this.pull();
    await this.push();
  }

  async getAheadBehind(): Promise<{ ahead: number; behind: number }> {
    try {
      const out = await this.runGit(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
      const [aheadStr, behindStr] = out.trim().split(/\s+/);
      return {
        ahead: Number(aheadStr) || 0,
        behind: Number(behindStr) || 0
      };
    } catch {
      return { ahead: 0, behind: 0 };
    }
  }

  async getDiffFilesWithSubtreeWorkingTree(targetRef: string, prefix: string): Promise<DiffFileEntry[]> {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
    const map = new Map<string, DiffFileEntry>();

    // 1. Compare subtree remote branch root directly against HEAD:<prefix>
    try {
      const out = await this.runGit(['diff', '--name-status', targetRef, `HEAD:${cleanPrefix}`]);
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim()) {
          continue;
        }
        const parts = line.split('\t');
        const rawStatus = parts[0] || 'M';
        const code = rawStatus[0] as 'M' | 'A' | 'D' | 'R';
        if (code === 'R' && parts.length >= 3) {
          const oldSub = unquoteGitPath(parts[1]).replace(/\\/g, '/');
          const newSub = unquoteGitPath(parts[2]).replace(/\\/g, '/');
          const fullPath = `${cleanPrefix}/${newSub}`;
          map.set(fullPath, { status: 'R', path: fullPath, oldPath: `${cleanPrefix}/${oldSub}`, targetPath: oldSub });
        } else if (parts.length >= 2) {
          const subPath = unquoteGitPath(parts[1]).replace(/\\/g, '/');
          const fullPath = `${cleanPrefix}/${subPath}`;
          map.set(fullPath, { status: code, path: fullPath, targetPath: subPath });
        }
      }
    } catch {
      // Fallback if HEAD:<prefix> doesn't exist yet
    }

    // 2. Overlay any uncommitted working-tree changes under <prefix>/
    const statusFiles = await this.getStatus();
    const prefixWithSlash = `${cleanPrefix}/`;
    for (const sf of statusFiles) {
      if (!sf.path.startsWith(prefixWithSlash)) {
        continue;
      }
      const subPath = sf.path.slice(prefixWithSlash.length);
      const localExists = fs.existsSync(path.join(this.workspaceRoot, sf.path));
      const localContent = localExists ? this.getWorkingTreeFileContent(sf.path) : '';
      let remoteExists = true;
      let remoteContent = '';
      try {
        remoteContent = await this.runGit(['show', `${targetRef}:${subPath}`]);
      } catch {
        remoteExists = false;
      }

      if (localExists && remoteExists && localContent === remoteContent) {
        map.delete(sf.path);
      } else if (!localExists && !remoteExists) {
        map.delete(sf.path);
      } else if (localExists && !remoteExists) {
        map.set(sf.path, { status: 'A', path: sf.path, targetPath: subPath });
      } else if (!localExists && remoteExists) {
        map.set(sf.path, { status: 'D', path: sf.path, targetPath: subPath });
      } else {
        map.set(sf.path, { status: 'M', path: sf.path, targetPath: subPath });
      }
    }

    return Array.from(map.values()).sort((a, b) => a.path.localeCompare(b.path));
  }

  async getDiffFilesWithWorkingTree(targetRef: string): Promise<DiffFileEntry[]> {
    const out = await this.runGit(['diff', '--name-status', targetRef]);
    const entries: DiffFileEntry[] = [];

    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      const parts = line.split('\t');
      const rawStatus = parts[0] || 'M';
      const code = rawStatus[0] as 'M' | 'A' | 'D' | 'R';
      if (code === 'R' && parts.length >= 3) {
        entries.push({ status: 'R', oldPath: parts[1].replace(/\\/g, '/'), path: parts[2].replace(/\\/g, '/') });
      } else if (parts.length >= 2) {
        entries.push({ status: code, path: parts[1].replace(/\\/g, '/') });
      }
    }

    return entries;
  }

  async getFileContentAtRef(ref: string, filePath: string): Promise<string> {
    const gitPath = filePath.replace(/\\/g, '/');
    try {
      return await this.runGit(['show', `${ref}:${gitPath}`]);
    } catch {
      return '';
    }
  }

  getWorkingTreeFileContent(filePath: string): string {
    const fullPath = path.join(this.workspaceRoot, filePath);
    if (!fs.existsSync(fullPath)) {
      return '';
    }
    return fs.readFileSync(fullPath, 'utf8');
  }

  writeWorkingTreeFileContent(filePath: string, content: string): void {
    const fullPath = path.join(this.workspaceRoot, filePath);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(fullPath, content, 'utf8');
  }

  async getThreeWayContent(filePath: string): Promise<ThreeWayContent> {
    const gitPath = filePath.replace(/\\/g, '/');
    const working = this.getWorkingTreeFileContent(gitPath);
    const currentBranch = await this.getCurrentBranch();

    let base = '';
    let ours = '';
    let theirs = '';
    let hasBaseStage = false;
    let hasOursStage = false;
    let hasTheirsStage = false;

    try {
      ours = await this.runGit(['show', `:2:${gitPath}`]);
      hasOursStage = true;
    } catch {
      ours = '';
    }
    try {
      theirs = await this.runGit(['show', `:3:${gitPath}`]);
      hasTheirsStage = true;
    } catch {
      theirs = '';
    }
    try {
      base = await this.runGit(['show', `:1:${gitPath}`]);
      hasBaseStage = true;
    } catch {
      base = '';
    }

    // Detect delete/modify conflicts from git status porcelain code (DU / UD / DD) and index stages
    let statusXY = '';
    try {
      const stOut = await this.runGit(['status', '--porcelain=v1', '--', gitPath]);
      const firstLine = stOut.split(/\r?\n/).find((l) => l.length >= 2);
      if (firstLine) {
        statusXY = firstLine.slice(0, 2);
      }
    } catch {
      // ignore
    }

    const oursDeleted = statusXY === 'DU' || statusXY === 'DD' || (hasBaseStage && !hasOursStage);
    const theirsDeleted = statusXY === 'UD' || statusXY === 'DD' || (hasBaseStage && !hasTheirsStage);
    const hasStages = hasOursStage || hasTheirsStage || hasBaseStage;

    let conflictType: ThreeWayContent['conflictType'] = 'modify-modify';
    if (oursDeleted && theirsDeleted) {
      conflictType = 'delete-delete';
    } else if (oursDeleted) {
      conflictType = 'delete-modify';
    } else if (theirsDeleted) {
      conflictType = 'modify-delete';
    }

    let theirsLabel = '传入版本 (Theirs)';
    try {
      const mergeHeadPath = path.join(this.workspaceRoot, '.git', 'MERGE_MSG');
      if (fs.existsSync(mergeHeadPath)) {
        const msg = fs.readFileSync(mergeHeadPath, 'utf8').split(/\r?\n/)[0] || '';
        const match = msg.match(/Merge branch '([^']+)'/);
        if (match) {
          theirsLabel = `传入: ${match[1]}`;
        }
      }
    } catch {
      // ignore
    }

    if (!hasStages) {
      // Fallback: reconstruct ours/theirs from conflict markers in working file
      const parsed = parseConflictMarkers(working);
      ours = parsed.ours;
      theirs = parsed.theirs;
      base = parsed.ours;
    }

    return {
      filePath: gitPath,
      base,
      ours,
      theirs,
      working,
      oursLabel: `本地: ${currentBranch}${oursDeleted ? ' (已删除)' : ''}`,
      theirsLabel: `${theirsLabel}${theirsDeleted ? ' (已删除)' : ''}`,
      oursDeleted,
      theirsDeleted,
      conflictType
    };
  }

  async resolveConflictAndStage(filePath: string, resolvedContent: string): Promise<void> {
    this.writeWorkingTreeFileContent(filePath, resolvedContent);
    await this.runGit(['add', '--', filePath.replace(/\\/g, '/')]);
  }

  async resolveConflictByDelete(filePath: string): Promise<void> {
    const gitPath = filePath.replace(/\\/g, '/');
    try {
      await this.runGit(['rm', '-f', '--', gitPath]);
    } catch {
      // Fallback: remove from index if already missing on disk
      await this.runGit(['rm', '--cached', '-f', '--', gitPath]);
    }
    const fullPath = path.join(this.workspaceRoot, filePath);
    if (fs.existsSync(fullPath)) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

function unquoteGitPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parseConflictMarkers(content: string): { ours: string; theirs: string } {
  const lines = content.split(/\r?\n/);
  const ours: string[] = [];
  const theirs: string[] = [];
  let state: 'normal' | 'ours' | 'theirs' = 'normal';

  for (const line of lines) {
    if (line.startsWith('<<<<<<<')) {
      state = 'ours';
      continue;
    }
    if (line.startsWith('=======') && state === 'ours') {
      state = 'theirs';
      continue;
    }
    if (line.startsWith('>>>>>>>') && state === 'theirs') {
      state = 'normal';
      continue;
    }

    if (state === 'normal') {
      ours.push(line);
      theirs.push(line);
    } else if (state === 'ours') {
      ours.push(line);
    } else {
      theirs.push(line);
    }
  }

  return { ours: ours.join('\n'), theirs: theirs.join('\n') };
}
