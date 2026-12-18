import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DiffFileEntry, GitService } from '../git/gitService';
import { DiscoveredRepo } from '../git/repoDiscovery';
import { SubrepoService, SubrepoStatus, SubrepoUnmergedError } from '../git/subrepoService';

export interface IndependentRepoSummary extends DiscoveredRepo {
  isActive: boolean;
  branch: string;
  changeCount: number;
  conflictCount: number;
  ahead: number;
  behind: number;
}

export interface MainViewCallbacks {
  onOpenFileDiff: (filePath: string) => void;
  onOpenFileDiffWithRef: (targetRef: string, filePath: string) => void;
  onSelectDiffSessionFile: (index: number) => void;
  onOpenThreeWayMerge: (filePath: string) => void;
  onOpenHistory: () => void;
  onShowBranchHistory: (branchName: string) => void;
  onShowFileHistory: (filePath: string) => void;
  onCompareWithCurrent: (branchName: string) => void;
  onCompareWithWorkingTree: (branchName: string) => void;
  onAfterGitChange: () => void;
}

const FAVORITES_KEY = 'gitJetStyle.favoriteBranches';
const VIEW_MODE_KEY = 'gitJetStyle.commitFileViewMode';

export class MainViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'gitJetStyle.mainView';
  private view?: vscode.WebviewView;
  private pendingTab?: 'commit' | 'branches' | 'subrepos' | 'diff';
  private diffSession: { currentLabel: string; targetRef: string; files: DiffFileEntry[]; activeIndex: number } | null = null;
  private cachedCommitFiles: DiffFileEntry[] = [];
  private cachedBranch = '';
  private cachedSubrepos: SubrepoStatus[] = [];
  private refreshInFlight = false;
  private refreshQueued = false;
  private commitRefreshInFlight = false;
  private commitRefreshQueued = false;
  private commitDirty = false;
  private lastCommitFingerprint = '';
  private subrepoInFlight = false;
  private subrepoQueued = false;
  private lastSubrepoFetchTime = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly getGitService: (repoPath?: string) => GitService | undefined,
    private readonly getSubrepoService: (repoPath?: string) => SubrepoService | undefined,
    private readonly getReposState: () => { repos: DiscoveredRepo[]; activeRepoPath?: string },
    private readonly onSelectRepo: (repoPath: string) => Promise<void>,
    private readonly callbacks: MainViewCallbacks
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.getHtml();

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.commitDirty = false;
        void this.refreshCommitOnly(false);
      }
    });

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      const git = this.getGitService();
      if (!git && msg.type !== 'setFileViewMode') {
        return;
      }

      try {
        switch (msg.type) {
          case 'ready':
          case 'refresh':
            await this.refresh();
            if (this.pendingTab) {
              this.view?.webview.postMessage({ type: 'switchTab', tab: this.pendingTab, focusSearch: this.pendingTab === 'branches' });
              this.pendingTab = undefined;
            }
            break;
          case 'tabActivated':
            if (msg.tab === 'commit') {
              void this.refreshCommitOnly();
            } else if (msg.tab === 'branches') {
              void this.refreshBranchesOnly();
            } else if (msg.tab === 'subrepos') {
              const shouldFetch = Date.now() - this.lastSubrepoFetchTime > 30_000;
              void this.refreshSubreposOnly(shouldFetch);
            }
            break;
          case 'setFileViewMode':
            await this.context.globalState.update(VIEW_MODE_KEY, msg.mode === 'list' ? 'list' : 'tree');
            break;
          case 'selectDiffSessionFile':
            if (typeof msg.index === 'number') {
              if (this.diffSession) {
                this.diffSession.activeIndex = msg.index;
              }
              this.callbacks.onSelectDiffSessionFile(msg.index);
            }
            break;
          case 'closeDiffSession':
            this.diffSession = null;
            this.view?.webview.postMessage({ type: 'diffSession', session: null });
            break;
          case 'openHistory':
            this.callbacks.onOpenHistory();
            break;

          // ===== Multi-Independent-Repo actions =====
          case 'selectRepo':
            if (msg.repoPath) {
              await this.onSelectRepo(msg.repoPath);
              if (msg.switchToCommit) {
                this.view?.webview.postMessage({ type: 'switchTab', tab: 'commit' });
              }
            }
            break;
          case 'repoPull': {
            const targetGit = this.getGitService(msg.repoPath);
            if (!targetGit) {
              return;
            }
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `正在拉取 ${msg.repoName}...` },
              async () => {
                await targetGit.pull();
              }
            );
            vscode.window.showInformationMessage(`拉取完成: ${msg.repoName}`);
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'repoPush': {
            const targetGit = this.getGitService(msg.repoPath);
            if (!targetGit) {
              return;
            }
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `正在推送 ${msg.repoName}...` },
              async () => {
                await targetGit.push();
              }
            );
            vscode.window.showInformationMessage(`推送完成: ${msg.repoName}`);
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'repoSync': {
            const targetGit = this.getGitService(msg.repoPath);
            if (!targetGit) {
              return;
            }
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `正在同步 ${msg.repoName}...` },
              async () => {
                await targetGit.sync();
              }
            );
            vscode.window.showInformationMessage(`同步完成: ${msg.repoName}`);
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'pullAllRepos':
          case 'syncAllRepos': {
            const isSync = msg.type === 'syncAllRepos';
            const { repos } = this.getReposState();
            const failed: string[] = [];
            await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: isSync ? `正在同步全部 ${repos.length} 个仓库...` : `正在拉取全部 ${repos.length} 个仓库...`
              },
              async () => {
                for (const r of repos) {
                  const g = this.getGitService(r.path);
                  if (!g) {
                    continue;
                  }
                  try {
                    if (isSync) {
                      await g.sync();
                    } else {
                      await g.pull();
                    }
                  } catch (e: unknown) {
                    const em = e instanceof Error ? e.message : String(e);
                    failed.push(`${r.name} (${em.split(/\r?\n/)[0]})`);
                  }
                }
              }
            );
            if (failed.length > 0) {
              vscode.window.showWarningMessage(`部分仓库操作失败：${failed.join('；')}`);
            } else {
              vscode.window.showInformationMessage(
                isSync ? `全部 ${repos.length} 个仓库同步完成` : `全部 ${repos.length} 个仓库拉取完成`
              );
            }
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }

          // ===== Commit tab actions =====
          case 'openDiff':
            this.callbacks.onOpenFileDiff(msg.path);
            break;
          case 'openMerge':
            this.callbacks.onOpenThreeWayMerge(msg.path);
            break;
          case 'openFile': {
            const { activeRepoPath } = this.getReposState();
            if (!activeRepoPath || !msg.path) {
              return;
            }
            const absPath = path.join(activeRepoPath, ...String(msg.path).split('/'));
            if (!fs.existsSync(absPath)) {
              vscode.window.showInformationMessage(`文件已在本地删除：${msg.path}`);
              return;
            }
            const uri = vscode.Uri.file(absPath);
            await vscode.window.showTextDocument(uri, { preview: false });
            break;
          }
          case 'revealInExplorer':
          case 'revealFileInOS': {
            const { activeRepoPath } = this.getReposState();
            if (!activeRepoPath || !msg.path) {
              return;
            }
            let targetPath = path.join(activeRepoPath, ...String(msg.path).split('/'));
            // If file was deleted locally, gracefully fall back to nearest existing parent folder
            while (!fs.existsSync(targetPath)) {
              const parent = path.dirname(targetPath);
              if (parent === targetPath) {
                break;
              }
              targetPath = parent;
            }
            if (!fs.existsSync(targetPath)) {
              vscode.window.showWarningMessage(`无法定位路径：${msg.path}`);
              return;
            }
            const uri = vscode.Uri.file(targetPath);
            await vscode.commands.executeCommand(
              msg.type === 'revealInExplorer' ? 'revealInExplorer' : 'revealFileInOS',
              uri
            );
            break;
          }
          case 'copyRelativePath': {
            if (!msg.path) {
              return;
            }
            await vscode.env.clipboard.writeText(String(msg.path));
            vscode.window.setStatusBarMessage(`已复制相对路径: ${msg.path}`, 2200);
            break;
          }
          case 'copyFullPath': {
            const { activeRepoPath } = this.getReposState();
            if (!activeRepoPath || !msg.path) {
              return;
            }
            const absPath = path.join(activeRepoPath, ...String(msg.path).split('/'));
            await vscode.env.clipboard.writeText(absPath);
            vscode.window.setStatusBarMessage(`已复制绝对路径: ${absPath}`, 2200);
            break;
          }
          case 'compareFileWithBranch': {
            if (!msg.path) {
              return;
            }
            const [branches, tags] = await Promise.all([git!.getBranches(), git!.getTags()]);
            const items: vscode.QuickPickItem[] = [
              ...branches.map((b) => ({
                label: b.name,
                description: b.isCurrent ? '(当前分支)' : (b.isRemote ? '远程分支' : '本地分支'),
                detail: b.subject || b.commitDate
              })),
              ...tags.map((t) => ({
                label: t,
                description: '标签 (Tag)'
              }))
            ];
            const fileName = String(msg.path).split('/').pop() || String(msg.path);
            const picked = await vscode.window.showQuickPick(items, {
              placeHolder: `选择要与 '${fileName}' 比较的分支或标签`
            });
            if (picked) {
              this.callbacks.onOpenFileDiffWithRef(picked.label, String(msg.path));
            }
            break;
          }
          case 'showFileHistory': {
            if (!msg.path) {
              return;
            }
            this.callbacks.onShowFileHistory(String(msg.path));
            break;
          }
          case 'deleteFile': {
            const { activeRepoPath } = this.getReposState();
            if (!activeRepoPath || !msg.path) {
              return;
            }
            const absPath = path.join(activeRepoPath, ...String(msg.path).split('/'));
            if (!fs.existsSync(absPath)) {
              vscode.window.showInformationMessage(`文件不存在：${msg.path}`);
              return;
            }
            const confirm = await vscode.window.showWarningMessage(
              `确定要从磁盘永久删除文件 '${msg.path}' 吗？`,
              { modal: true },
              '确定删除'
            );
            if (confirm === '确定删除') {
              await fs.promises.rm(absPath, { force: true });
              vscode.window.showInformationMessage(`已删除文件: ${msg.path}`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'getLastCommitMessage': {
            const lastMsg = await git!.getLastCommitMessage();
            this.view?.webview.postMessage({ type: 'lastCommitMessage', message: lastMsg });
            break;
          }
          case 'revert': {
            const files: string[] = msg.files || [];
            if (files.length === 0) {
              vscode.window.showInformationMessage('请先勾选要回滚的文件');
              return;
            }
            const confirm = await vscode.window.showWarningMessage(
              `确定要回滚这 ${files.length} 个文件的本地更改吗？未提交的修改将会丢失。`,
              { modal: true },
              '确定回滚'
            );
            if (confirm === '确定回滚') {
              await git!.revertFiles(files);
              vscode.window.showInformationMessage(`已回滚 ${files.length} 个文件`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'commit': {
            const files: string[] = msg.files || [];
            const message: string = msg.message || '';
            const amend: boolean = !!msg.amend;
            const push: boolean = !!msg.push;

            await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: push ? '正在提交并推送...' : '正在提交...',
                cancellable: false
              },
              async () => {
                await git!.commitFiles(files, message, amend, push);
              }
            );

            vscode.window.showInformationMessage(push ? '提交并推送成功' : '提交成功');
            this.view?.webview.postMessage({ type: 'commitSuccess' });
            this.callbacks.onAfterGitChange();
            break;
          }

          // ===== Branches tab actions =====
          case 'toggleFavorite': {
            const favs = new Set(this.getFavorites());
            if (favs.has(msg.branch)) {
              favs.delete(msg.branch);
            } else {
              favs.add(msg.branch);
            }
            await this.context.globalState.update(FAVORITES_KEY, Array.from(favs));
            await this.refresh();
            break;
          }
          case 'pull':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: '正在更新项目 (git pull)...' },
              async () => {
                await git!.pull();
              }
            );
            vscode.window.showInformationMessage('更新项目完成');
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          case 'pushCurrent':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: '正在推送当前分支 (git push)...' },
              async () => {
                await git!.push();
              }
            );
            vscode.window.showInformationMessage('推送成功');
            await this.refresh();
            break;
          case 'syncCurrent':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: '正在同步更改 (拉取 + 推送)...' },
              async () => {
                await git!.sync();
              }
            );
            vscode.window.showInformationMessage('同步完成');
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;

          // ===== Multi-Repo (Subrepo) tab actions =====
          case 'fetchSubrepos': {
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: '正在获取所有子仓最新状态...' },
              async () => {
                await this.refresh(true);
              }
            );
            break;
          }
          case 'pullSubrepo': {
            const sub = this.getSubrepoService();
            if (!sub) {
              return;
            }
            const branch = await git!.getCurrentBranch();
            try {
              let summary = '';
              await vscode.window.withProgress(
                {
                  location: vscode.ProgressLocation.Notification,
                  title: `正在从 ${msg.remote}/${branch} 拉取合并到 ${msg.prefix}...`
                },
                async () => {
                  summary = await sub.pullSubrepo(msg.remote, msg.prefix, branch);
                }
              );
              vscode.window.showInformationMessage(summary || `已将 ${msg.remote}/${branch} 合入 ${msg.prefix}`);
            } catch (e: unknown) {
              const handled = await this.handleConflictsIfAny(`拉取子仓 ${msg.prefix}`);
              if (!handled) {
                throw e;
              }
            }
            await this.refresh(false);
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'compareSubrepo': {
            if (msg.remote && msg.branch) {
              this.callbacks.onCompareWithWorkingTree(`${msg.remote}/${msg.branch}`);
            }
            break;
          }
          case 'pushSubrepo': {
            const sub = this.getSubrepoService();
            if (!sub) {
              return;
            }
            const branch = await git!.getCurrentBranch();
            const pushMode = vscode.workspace
              .getConfiguration('gitJetStyle')
              .get<'commit-tree' | 'subtree'>('subrepoPushMode', 'commit-tree');
            try {
              let summary = '';
              await vscode.window.withProgress(
                {
                  location: vscode.ProgressLocation.Notification,
                  title: `正在同步推送 ${msg.prefix} → ${msg.remote}/${branch}...`
                },
                async () => {
                  summary = await sub.pushSubrepo(msg.remote, msg.prefix, branch, pushMode, false);
                }
              );
              vscode.window.showInformationMessage(summary);
              await this.refresh(false);
            } catch (e: unknown) {
              if (!(e instanceof SubrepoUnmergedError)) {
                throw e;
              }
              const shortHash = e.remoteCommitHash.slice(0, 7);
              const choice = await vscode.window.showWarningMessage(
                `${e.remote}/${e.branch} 存在未在本地 Git 祖先记录中的远端提交：${shortHash} — "${e.remoteSubject}"`,
                {
                  modal: true,
                  detail:
                    `• 查看差异：打开 ${e.prefix}/ 与 ${e.remote}/${e.branch} 的精准并排对比\n` +
                    `• 先拉取合并：把远端提交合入本地后再推送（推荐）\n` +
                    `• 确认已合入，继续推送：若你已通过其他方式合入该提交，将以 ${shortHash} 为父提交安全 Fast-Forward 推送（完整保留同事历史，不强推）`
                },
                '查看差异',
                '先拉取合并',
                '确认已合入，继续推送'
              );
              if (choice === '查看差异') {
                this.callbacks.onCompareWithWorkingTree(`${e.remote}/${e.branch}`);
              } else if (choice === '先拉取合并') {
                try {
                  let pullSummary = '';
                  await vscode.window.withProgress(
                    {
                      location: vscode.ProgressLocation.Notification,
                      title: `正在从 ${e.remote}/${e.branch} 拉取合并到 ${e.prefix}...`
                    },
                    async () => {
                      pullSummary = await sub.pullSubrepo(e.remote, e.prefix, e.branch);
                    }
                  );
                  vscode.window.showInformationMessage(pullSummary || `已将 ${e.remote}/${e.branch} 合入 ${e.prefix}`);
                } catch (pullErr: unknown) {
                  const handled = await this.handleConflictsIfAny(`拉取子仓 ${e.prefix}`);
                  if (!handled) {
                    throw pullErr;
                  }
                }
                await this.refresh(false);
                this.callbacks.onAfterGitChange();
              } else if (choice === '确认已合入，继续推送') {
                let forceSummary = '';
                await vscode.window.withProgress(
                  {
                    location: vscode.ProgressLocation.Notification,
                    title: `正在以 ${shortHash} 为父提交安全推送 ${e.prefix} → ${e.remote}/${e.branch}...`
                  },
                  async () => {
                    forceSummary = await sub.pushSubrepo(e.remote, e.prefix, e.branch, pushMode, true);
                  }
                );
                vscode.window.showInformationMessage(forceSummary);
                await this.refresh(false);
              }
            }
            break;
          }
          case 'pushAllSubrepos': {
            const sub = this.getSubrepoService();
            if (!sub) {
              return;
            }
            const branch = await git!.getCurrentBranch();
            const cfg = vscode.workspace.getConfiguration('gitJetStyle');
            const mappings = cfg.get<Record<string, string>>('subrepoMappings', {});
            const ignored = cfg.get<string[]>('ignoredSubrepoRemotes', []);
            const pushMode = cfg.get<'commit-tree' | 'subtree'>('subrepoPushMode', 'commit-tree');

            const results: string[] = [];
            const skipped: string[] = [];

            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: '正在检查并同步全部子仓...' },
              async () => {
                const statuses = await sub.getSubrepoStatuses(branch, mappings, true, ignored);
                for (const st of statuses) {
                  if (st.state === 'synced') {
                    results.push(`${st.prefix}: 已一致`);
                  } else if (st.state === 'ahead' || st.state === 'remote-missing') {
                    const r = await sub.pushSubrepo(st.remote, st.prefix, branch, pushMode);
                    results.push(r);
                  } else {
                    skipped.push(`${st.prefix} (${st.stateLabel})`);
                  }
                }
              }
            );

            if (skipped.length > 0) {
              vscode.window.showWarningMessage(
                `部分子仓有协作者未合并提交，已跳过以防覆盖：${skipped.join('、')}。请先点击「拉取合并」。`
              );
            } else {
              vscode.window.showInformationMessage(`全部子仓同步完成：${results.join(' | ')}`);
            }
            await this.refresh(false);
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'addSubrepoMapping': {
            const sub = this.getSubrepoService();
            if (!sub) {
              return;
            }
            const existingRemotes = (await sub.listRemotes()).filter((r) => r.name !== 'origin');
            const remoteChoices: Array<vscode.QuickPickItem & { value: string }> = [
              ...existingRemotes.map((r) => ({
                label: r.name,
                description: r.url,
                value: r.name
              })),
              {
                label: '$(add) 新建 Git 远程仓库 (git remote add)...',
                description: '输入新的远程名与 Git 地址',
                value: '__new__'
              }
            ];

            const pickedRemote = await vscode.window.showQuickPick(remoteChoices, {
              placeHolder: '第一步：选择已有的远程仓库，或新建一个远程仓库'
            });
            if (!pickedRemote) {
              return;
            }

            let remoteName = pickedRemote.value;
            if (remoteName === '__new__') {
              const nameInput = await vscode.window.showInputBox({
                prompt: '输入新远程仓库名称（例如 vigoai-director）',
                placeHolder: 'vigoai-director'
              });
              if (!nameInput || !nameInput.trim()) {
                return;
              }
              const urlInput = await vscode.window.showInputBox({
                prompt: `输入 '${nameInput.trim()}' 的远程 Git 地址`,
                placeHolder: 'https://git.example.com/team/SubRepo.git'
              });
              if (!urlInput || !urlInput.trim()) {
                return;
              }
              remoteName = nameInput.trim();
              await sub.addRemote(remoteName, urlInput.trim());
            }

            const dirs = sub.listTopLevelDirs();
            const dirChoices: Array<vscode.QuickPickItem & { value: string }> = [
              ...dirs.map((d) => ({ label: d, description: '工作区一级目录', value: d })),
              { label: '$(edit) 手动输入相对路径...', description: '例如 packages/web', value: '__custom__' }
            ];
            const pickedDir = await vscode.window.showQuickPick(dirChoices, {
              placeHolder: `第二步：选择与 '${remoteName}' 关联的本地子目录`
            });
            if (!pickedDir) {
              return;
            }

            let prefix = pickedDir.value;
            if (prefix === '__custom__') {
              const customDir = await vscode.window.showInputBox({
                prompt: `输入与 '${remoteName}' 关联的相对目录路径`,
                placeHolder: '例如 StoryDirector 或 packages/web'
              });
              if (!customDir || !customDir.trim()) {
                return;
              }
              prefix = customDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            }

            const cfg = vscode.workspace.getConfiguration('gitJetStyle');
            const currentMappings = { ...cfg.get<Record<string, string>>('subrepoMappings', {}) };
            currentMappings[remoteName] = prefix;
            await cfg.update('subrepoMappings', currentMappings, vscode.ConfigurationTarget.Workspace);

            // Also un-ignore if previously unlinked
            const ignored = cfg.get<string[]>('ignoredSubrepoRemotes', []).filter((r) => r !== remoteName);
            await cfg.update('ignoredSubrepoRemotes', ignored, vscode.ConfigurationTarget.Workspace);

            vscode.window.showInformationMessage(`已添加多仓关联：${prefix} ↔ ${remoteName}`);
            await this.refresh(false);
            break;
          }
          case 'removeSubrepoMapping': {
            const sub = this.getSubrepoService();
            if (!sub) {
              return;
            }
            const remoteName: string = msg.remote;
            const prefix: string = msg.prefix;
            const choice = await vscode.window.showWarningMessage(
              `要解除子仓关联 '${prefix} ↔ ${remoteName}' 吗？`,
              { modal: true },
              '仅解除插件关联',
              '解除关联并移除 git remote'
            );
            if (!choice) {
              return;
            }

            const cfg = vscode.workspace.getConfiguration('gitJetStyle');
            const currentMappings = { ...cfg.get<Record<string, string>>('subrepoMappings', {}) };
            delete currentMappings[remoteName];
            await cfg.update('subrepoMappings', currentMappings, vscode.ConfigurationTarget.Workspace);

            if (choice === '解除关联并移除 git remote') {
              await sub.removeRemote(remoteName);
              vscode.window.showInformationMessage(`已解除关联并移除远程 '${remoteName}'`);
            } else {
              const ignored = new Set(cfg.get<string[]>('ignoredSubrepoRemotes', []));
              ignored.add(remoteName);
              await cfg.update('ignoredSubrepoRemotes', Array.from(ignored), vscode.ConfigurationTarget.Workspace);
              vscode.window.showInformationMessage(`已解除插件中的子仓关联 '${prefix} ↔ ${remoteName}'`);
            }
            await this.refresh(false);
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'fetch':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: '正在获取远程分支 (git fetch)...' },
              async () => {
                await git!.fetch();
              }
            );
            vscode.window.showInformationMessage('获取远程分支完成');
            await this.refresh();
            break;
          case 'createBranch': {
            const fromBranch: string | undefined = msg.from;
            const newName = await vscode.window.showInputBox({
              prompt: fromBranch ? `从 '${fromBranch}' 新建分支` : '新建分支名称',
              placeHolder: '例如: feature/my-feature'
            });
            if (newName && newName.trim()) {
              await git!.createBranch(newName.trim(), fromBranch);
              vscode.window.showInformationMessage(`已创建并切换到分支 ${newName.trim()}`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'checkoutRevision': {
            const ref = await vscode.window.showInputBox({
              prompt: '输入要签出的 Tag 名称或 Commit Hash',
              placeHolder: '例如: v1.0.0 或 a1b2c3d'
            });
            if (ref && ref.trim()) {
              await git!.checkoutRevision(ref.trim());
              vscode.window.showInformationMessage(`已签出: ${ref.trim()}`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'checkout': {
            try {
              await git!.checkoutBranch(msg.branch, !!msg.isRemote);
              vscode.window.showInformationMessage(`已签出分支: ${msg.branch}`);
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              const isOverwriteErr =
                errMsg.includes('would be overwritten by checkout') ||
                errMsg.includes('Please commit your changes or stash them');
              if (!isOverwriteErr) {
                throw e;
              }

              const choice = await vscode.window.showWarningMessage(
                `切到 '${msg.branch}' 时以下本地未提交更改将被覆盖：`,
                {
                  modal: true,
                  detail: `${errMsg}\n\n• 智能签出：自动暂存当前更改，切到目标分支后迁入（有冲突时用三方合并解决）\n• 强制签出：丢弃这些冲突的本地更改直接切换`
                },
                '智能签出 (携带更改)',
                '强制签出 (丢弃冲突更改)'
              );
              if (choice === '智能签出 (携带更改)') {
                const res = await vscode.window.withProgress(
                  {
                    location: vscode.ProgressLocation.Notification,
                    title: `正在智能签出 '${msg.branch}' 并迁移本地更改...`
                  },
                  async () => git!.smartCheckoutBranch(msg.branch, !!msg.isRemote)
                );
                if (res.hadConflict) {
                  await this.handleConflictsIfAny(`智能签出 '${msg.branch}'`);
                } else {
                  vscode.window.showInformationMessage(`已智能签出 '${msg.branch}' 并带入本地更改`);
                }
              } else if (choice === '强制签出 (丢弃冲突更改)') {
                await git!.forceCheckoutBranch(msg.branch, !!msg.isRemote);
                vscode.window.showInformationMessage(`已强制签出分支: ${msg.branch}`);
              } else {
                return;
              }
            }
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'checkoutAndRebase': {
            const onto = await git!.getCurrentBranch();
            try {
              await git!.checkoutAndRebase(msg.branch, onto, !!msg.isRemote);
              vscode.window.showInformationMessage(`已签出 '${msg.branch}' 并变基到 '${onto}'`);
            } catch (e: unknown) {
              const handled = await this.handleConflictsIfAny(`签出并变基 '${msg.branch}'`);
              if (!handled) {
                const errMsg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage(`签出并变基失败: ${errMsg}`);
              }
            }
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'checkoutAndUpdate':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `正在签出并更新 '${msg.branch}'...` },
              async () => {
                await git!.checkoutAndUpdate(msg.branch, !!msg.isRemote);
              }
            );
            vscode.window.showInformationMessage(`已签出并更新分支: ${msg.branch}`);
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          case 'updateBranch':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `正在更新分支 '${msg.branch}'...` },
              async () => {
                await git!.updateBranch(msg.branch, !!msg.isCurrent, msg.upstream);
              }
            );
            vscode.window.showInformationMessage(`分支 '${msg.branch}' 已更新`);
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          case 'compareWithCurrent':
            this.callbacks.onCompareWithCurrent(msg.branch);
            break;
          case 'compareWorkingTree':
            this.callbacks.onCompareWithWorkingTree(msg.branch);
            break;
          case 'showBranchHistory':
            if (msg.branch) {
              this.callbacks.onShowBranchHistory(String(msg.branch));
            }
            break;
          case 'merge': {
            const current = await git!.getCurrentBranch();
            try {
              await git!.mergeBranch(msg.branch);
              vscode.window.showInformationMessage(`已将 '${msg.branch}' 合并到 '${current}'`);
            } catch (e: unknown) {
              const handled = await this.handleConflictsIfAny(`合并 '${msg.branch}'`);
              if (!handled) {
                const errMsg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage(`合并失败: ${errMsg}`);
              }
            }
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'rebase': {
            const current = await git!.getCurrentBranch();
            try {
              await git!.rebaseBranch(msg.branch);
              vscode.window.showInformationMessage(`已将 '${current}' 变基到 '${msg.branch}'`);
            } catch (e: unknown) {
              const handled = await this.handleConflictsIfAny(`变基到 '${msg.branch}'`);
              if (!handled) {
                const errMsg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage(`变基失败: ${errMsg}`);
              }
            }
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'newWorktree': {
            const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
            const safeName = String(msg.branch).replace(/[^\w.-]+/g, '-');
            const defaultDir = root ? path.join(path.dirname(root), `${path.basename(root)}-${safeName}`) : '';
            const targetDir = await vscode.window.showInputBox({
              prompt: `从 '${msg.branch}' 新建工作树 (Worktree) 目录路径`,
              value: defaultDir
            });
            if (targetDir && targetDir.trim()) {
              await git!.createWorktree(msg.branch, targetDir.trim());
              const openChoice = await vscode.window.showInformationMessage(
                `工作树已创建: ${targetDir.trim()}`,
                '在新窗口打开'
              );
              if (openChoice === '在新窗口打开') {
                await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetDir.trim()), true);
              }
            }
            break;
          }
          case 'push':
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `正在推送 ${msg.branch}...` },
              async () => {
                await git!.push(msg.branch);
              }
            );
            vscode.window.showInformationMessage(`推送成功: ${msg.branch}`);
            await this.refresh();
            break;
          case 'rename': {
            const newName = await vscode.window.showInputBox({
              prompt: `重命名分支 '${msg.branch}'`,
              value: msg.branch
            });
            if (newName && newName.trim() && newName.trim() !== msg.branch) {
              await git!.renameBranch(msg.branch, newName.trim());
              vscode.window.showInformationMessage(`已重命名为 ${newName.trim()}`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'delete': {
            if (msg.isRemote) {
              const confirm = await vscode.window.showWarningMessage(
                `确定要删除远程分支 '${msg.branch}' 吗？此操作会影响远程仓库。`,
                { modal: true },
                '删除远程分支'
              );
              if (confirm === '删除远程分支') {
                await git!.deleteRemoteBranch(msg.branch);
                vscode.window.showInformationMessage(`已删除远程分支: ${msg.branch}`);
                await this.refresh();
              }
            } else {
              const confirm = await vscode.window.showWarningMessage(
                `确定要删除本地分支 '${msg.branch}' 吗？`,
                { modal: true },
                '删除',
                '强制删除 (-D)'
              );
              if (confirm === '删除' || confirm === '强制删除 (-D)') {
                await git!.deleteBranch(msg.branch, confirm === '强制删除 (-D)');
                vscode.window.showInformationMessage(`已删除分支: ${msg.branch}`);
                await this.refresh();
                this.callbacks.onAfterGitChange();
              }
            }
            break;
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Git-JetStyle: ${message}`);
        this.view?.webview.postMessage({ type: 'busy', busy: false });
      } finally {
        if (msg.opKey) {
          this.view?.webview.postMessage({ type: 'opDone', opKey: msg.opKey });
        }
      }
    });
  }

  private async handleConflictsIfAny(actionLabel: string): Promise<boolean> {
    const git = this.getGitService();
    if (!git) {
      return false;
    }
    const status = await git.getStatus();
    const conflicts = status.filter((f) => f.status === 'conflicted');
    if (conflicts.length === 0) {
      return false;
    }

    // Auto-switch sidebar to Commit tab so the red Conflict box is immediately visible
    this.view?.webview.postMessage({ type: 'switchTab', tab: 'commit' });

    if (conflicts.length === 1) {
      // Single conflict: directly pop open the 3-Way Merge editor (JetBrains UX)
      this.callbacks.onOpenThreeWayMerge(conflicts[0].path);
      vscode.window.showWarningMessage(`${actionLabel}产生 1 个冲突文件，已自动打开左中右三方合并器`);
    } else {
      const choice = await vscode.window.showWarningMessage(
        `${actionLabel}产生 ${conflicts.length} 个冲突文件，已切换至「提交」页签`,
        '立即打开三方合并',
        '选择冲突文件...'
      );
      if (choice === '立即打开三方合并') {
        this.callbacks.onOpenThreeWayMerge(conflicts[0].path);
      } else if (choice === '选择冲突文件...') {
        const picked = await vscode.window.showQuickPick(
          conflicts.map((c) => c.path),
          { placeHolder: '选择要进行三方合并的冲突文件' }
        );
        if (picked) {
          this.callbacks.onOpenThreeWayMerge(picked);
        }
      }
    }
    return true;
  }

  getCachedCommitDiffInfo(): { branch: string; files: DiffFileEntry[] } {
    return { branch: this.cachedBranch, files: this.cachedCommitFiles };
  }

  async focusTab(tab: 'commit' | 'branches' | 'subrepos' | 'diff'): Promise<void> {
    this.pendingTab = tab;
    await vscode.commands.executeCommand('gitJetStyle.mainView.focus');
    if (this.view) {
      this.view.webview.postMessage({ type: 'switchTab', tab, focusSearch: tab === 'branches' });
      this.pendingTab = undefined;
    }
  }

  setDiffSession(currentLabel: string, targetRef: string, files: DiffFileEntry[], activeIndex: number, autoFocus = true): void {
    this.diffSession = { currentLabel, targetRef, files, activeIndex };
    this.view?.webview.postMessage({ type: 'diffSession', session: this.diffSession, autoFocus });
  }

  updateActiveDiffIndex(activeIndex: number): void {
    if (!this.diffSession) {
      return;
    }
    this.diffSession.activeIndex = activeIndex;
    this.view?.webview.postMessage({ type: 'diffActiveIndex', activeIndex });
  }

  private getFavorites(): string[] {
    return this.context.globalState.get<string[]>(FAVORITES_KEY, []);
  }

  isVisible(): boolean {
    return Boolean(this.view?.visible);
  }

  markCommitDirty(): void {
    this.commitDirty = true;
  }

  private computeCommitFingerprint(
    branch: string,
    aheadBehind: { ahead: number; behind: number },
    files: Array<{ path: string; status: string; indexStatus: string; workTreeStatus: string; originalPath?: string }>
  ): string {
    return `${branch}|${aheadBehind.ahead}|${aheadBehind.behind}|${files
      .map((f) => `${f.path}:${f.status}:${f.indexStatus}${f.workTreeStatus}:${f.originalPath || ''}`)
      .join(';')}`;
  }

  async refreshCommitOnly(force = false): Promise<void> {
    if (!this.view) {
      return;
    }
    if (this.commitRefreshInFlight) {
      this.commitRefreshQueued = true;
      return;
    }
    this.commitRefreshInFlight = true;
    this.commitDirty = false;
    try {
      const { activeRepoPath } = this.getReposState();
      const git = this.getGitService(activeRepoPath);
      if (!git || !(await git.isGitRepo())) {
        return;
      }
      const showBadge = vscode.workspace.getConfiguration('gitJetStyle').get<boolean>('showActivityBarBadge', true);
      const [files, branch, aheadBehind] = await Promise.all([
        git.getStatus(),
        git.getCurrentBranch(),
        git.getAheadBehind()
      ]);
      this.cachedBranch = branch;
      this.cachedCommitFiles = files
        .filter((f) => f.status !== 'conflicted')
        .map((f) => ({
          path: f.path,
          oldPath: f.originalPath,
          status:
            f.status === 'added' || f.status === 'untracked'
              ? 'A'
              : f.status === 'deleted'
                ? 'D'
                : f.status === 'renamed'
                  ? 'R'
                  : 'M'
        }));
      const badgeCount = showBadge ? files.length : 0;
      this.view.badge =
        badgeCount > 0
          ? { value: badgeCount, tooltip: `${badgeCount} 个未提交的更改` }
          : { value: 0, tooltip: '' };

      const fingerprint = this.computeCommitFingerprint(branch, aheadBehind, files);
      if (!force && fingerprint === this.lastCommitFingerprint) {
        return;
      }
      this.lastCommitFingerprint = fingerprint;
      this.view.webview.postMessage({ type: 'commitFilesUpdate', files, branch, aheadBehind });
    } finally {
      this.commitRefreshInFlight = false;
      if (this.commitRefreshQueued) {
        this.commitRefreshQueued = false;
        void this.refreshCommitOnly(false);
      }
    }
  }

  async refreshBranchesOnly(): Promise<void> {
    if (!this.view) {
      return;
    }
    const { activeRepoPath } = this.getReposState();
    const git = this.getGitService(activeRepoPath);
    if (!git || !(await git.isGitRepo())) {
      return;
    }
    const [branch, branches, aheadBehind] = await Promise.all([
      git.getCurrentBranch(),
      git.getBranches(),
      git.getAheadBehind()
    ]);
    this.cachedBranch = branch;
    this.view.webview.postMessage({
      type: 'branchesUpdate',
      branch,
      branches,
      aheadBehind,
      favorites: this.getFavorites()
    });
  }

  async refreshSubreposOnly(doFetch = false): Promise<void> {
    if (!this.view) {
      return;
    }
    if (this.subrepoInFlight && !doFetch) {
      this.subrepoQueued = true;
      return;
    }
    const { activeRepoPath } = this.getReposState();
    const git = this.getGitService(activeRepoPath);
    const sub = this.getSubrepoService(activeRepoPath);
    if (!git || !sub || !(await git.isGitRepo())) {
      return;
    }
    const cfg = vscode.workspace.getConfiguration('gitJetStyle');
    const subrepoMappings = cfg.get<Record<string, string>>('subrepoMappings', {});
    const ignoredRemotes = cfg.get<string[]>('ignoredSubrepoRemotes', []);
    const branch = this.cachedBranch || (await git.getCurrentBranch());
    if (!branch || branch.startsWith('HEAD (')) {
      return;
    }
    this.subrepoInFlight = true;
    if (doFetch) {
      this.lastSubrepoFetchTime = Date.now();
      this.view?.webview.postMessage({ type: 'subrepoChecking', checking: true });
    }
    try {
      const subrepos = await sub.getSubrepoStatuses(branch, subrepoMappings, doFetch, ignoredRemotes);
      this.cachedSubrepos = subrepos;
      this.view?.webview.postMessage({ type: 'subrepos', subrepos });
    } catch {
      // ignore
    } finally {
      this.subrepoInFlight = false;
      if (doFetch) {
        this.view?.webview.postMessage({ type: 'subrepoChecking', checking: false });
      }
      if (this.subrepoQueued) {
        this.subrepoQueued = false;
        void this.refreshSubreposOnly(false);
      }
    }
  }

  async refresh(fetchSubrepos = false): Promise<void> {
    if (!this.view) {
      return;
    }
    if (this.refreshInFlight && !fetchSubrepos) {
      this.refreshQueued = true;
      return;
    }
    this.refreshInFlight = true;

    try {
      const { repos, activeRepoPath } = this.getReposState();
      const git = this.getGitService(activeRepoPath);
      const cfg = vscode.workspace.getConfiguration('gitJetStyle');
      const defaultMode = cfg.get<string>('defaultFileViewMode', 'tree');
      const showBadge = cfg.get<boolean>('showActivityBarBadge', true);
      const subrepoMappings = cfg.get<Record<string, string>>('subrepoMappings', {});
      const ignoredRemotes = cfg.get<string[]>('ignoredSubrepoRemotes', []);
      const effectiveMode = this.context.globalState.get<string>(VIEW_MODE_KEY, defaultMode);

      if (!git || !(await git.isGitRepo())) {
        this.view.badge = { value: 0, tooltip: '' };
        this.cachedSubrepos = [];
        this.view.webview.postMessage({
          type: 'state',
          isRepo: false,
          files: [],
          recentMessages: [],
          branch: '',
          branches: [],
          favorites: [],
          aheadBehind: { ahead: 0, behind: 0 },
          subrepos: [],
          independentRepos: [],
          activeRepoPath: '',
          fileViewMode: effectiveMode
        });
        return;
      }

      // Phase 1 (FAST): Fetch core Git state and immediately update Commit & Branches UI
      const [files, recentMessages, branch, branches, aheadBehind] = await Promise.all([
        git.getStatus(),
        git.getRecentCommitMessages(15),
        git.getCurrentBranch(),
        git.getBranches(),
        git.getAheadBehind()
      ]);

      this.cachedBranch = branch;
      this.cachedCommitFiles = files
        .filter((f) => f.status !== 'conflicted')
        .map((f) => ({
          path: f.path,
          oldPath: f.originalPath,
          status:
            f.status === 'added' || f.status === 'untracked'
              ? 'A'
              : f.status === 'deleted'
                ? 'D'
                : f.status === 'renamed'
                  ? 'R'
                  : 'M'
        }));

      let independentRepos: IndependentRepoSummary[] = [];
      if (repos.length > 1) {
        independentRepos = await Promise.all(
          repos.map(async (r) => {
            if (r.path === activeRepoPath) {
              return {
                ...r,
                isActive: true,
                branch,
                changeCount: files.length,
                conflictCount: files.filter((f) => f.status === 'conflicted').length,
                ahead: aheadBehind.ahead,
                behind: aheadBehind.behind
              };
            }
            const rg = this.getGitService(r.path);
            if (!rg) {
              return { ...r, isActive: false, branch: '-', changeCount: 0, conflictCount: 0, ahead: 0, behind: 0 };
            }
            try {
              const [rBranch, rStatus, rAb] = await Promise.all([
                rg.getCurrentBranch(),
                rg.getStatus(),
                rg.getAheadBehind()
              ]);
              return {
                ...r,
                isActive: false,
                branch: rBranch,
                changeCount: rStatus.length,
                conflictCount: rStatus.filter((f) => f.status === 'conflicted').length,
                ahead: rAb.ahead,
                behind: rAb.behind
              };
            } catch {
              return { ...r, isActive: false, branch: '-', changeCount: 0, conflictCount: 0, ahead: 0, behind: 0 };
            }
          })
        );
      }

      const badgeCount = showBadge ? files.length : 0;
      this.view.badge =
        badgeCount > 0
          ? { value: badgeCount, tooltip: `${badgeCount} 个未提交的更改` }
          : { value: 0, tooltip: '' };
      this.lastCommitFingerprint = this.computeCommitFingerprint(branch, aheadBehind, files);
      this.commitDirty = false;

      // Send Phase 1 immediately so Commit list & badge update in <150ms!
      this.view.webview.postMessage({
        type: 'state',
        isRepo: true,
        files,
        recentMessages,
        branch,
        branches,
        favorites: this.getFavorites(),
        aheadBehind,
        subrepos: this.cachedSubrepos,
        independentRepos,
        activeRepoPath: activeRepoPath || '',
        fileViewMode: effectiveMode
      });

      // Phase 2 (ASYNC BACKGROUND): Compute subrepo statuses without blocking Commit/Branches UI
      const sub = this.getSubrepoService(activeRepoPath);
      if (sub && branch && !branch.startsWith('HEAD (')) {
        const runSubrepos = async (doFetch: boolean) => {
          if (this.subrepoInFlight && !doFetch) {
            this.subrepoQueued = true;
            return;
          }
          this.subrepoInFlight = true;
          try {
            const subrepos = await sub.getSubrepoStatuses(branch, subrepoMappings, doFetch, ignoredRemotes);
            this.cachedSubrepos = subrepos;
            this.view?.webview.postMessage({ type: 'subrepos', subrepos });
          } catch {
            // ignore background subrepo errors
          } finally {
            this.subrepoInFlight = false;
            if (this.subrepoQueued) {
              this.subrepoQueued = false;
              void runSubrepos(false);
            }
          }
        };
        if (fetchSubrepos) {
          await runSubrepos(true);
        } else {
          void runSubrepos(false);
        }
      }
    } finally {
      this.refreshInFlight = false;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        void this.refresh(false);
      }
    }
  }

  private getHtml(): string {
    const isMac = process.platform === 'darwin';
    const isWin = process.platform === 'win32';
    const osRevealLabel = isMac
      ? '在访达 (Finder) 中显示'
      : isWin
        ? '在文件资源管理器中显示'
        : '在文件管理器中显示';
    const commitShortcutHint = isMac ? '⌘+Enter 提交' : 'Ctrl+Enter 提交';
    return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    overflow: hidden;
  }
  .shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  /* Top Context Bar (Row 1: Branch + Sync) & Tab Bar (Row 2: Commit / Branches / Multi-Repo) */
  .context-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px 4px;
    flex-shrink: 0;
  }
  .top-header {
    display: flex;
    align-items: center;
    padding: 0 8px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    flex-shrink: 0;
  }
  .tabs {
    display: flex;
    width: 100%;
    gap: 4px;
  }
  .tab-btn {
    flex: 1;
    justify-content: center;
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--vscode-foreground);
    opacity: 0.7;
    padding: 5px 6px 6px;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .tab-btn:hover { opacity: 1; }
  .tab-btn.active {
    opacity: 1;
    font-weight: 600;
    border-bottom-color: var(--vscode-focusBorder, #3574f0);
  }
  .tab-badge {
    font-size: 10.5px;
    padding: 0 5px;
    border-radius: 8px;
    background: var(--vscode-badge-background, #3574f0);
    color: var(--vscode-badge-foreground, #fff);
    line-height: 16px;
  }
  .spacer { flex: 1; }
  .branch-pill {
    font-size: 12px;
    font-weight: 500;
    padding: 4px 10px;
    border-radius: 4px;
    border: 1px solid transparent;
    background: var(--vscode-badge-background, #3574f0);
    color: var(--vscode-badge-foreground, #fff);
    max-width: 150px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .repo-select {
    background: var(--vscode-dropdown-background);
    color: var(--vscode-dropdown-foreground);
    border: 1px solid var(--vscode-dropdown-border, rgba(128,128,128,0.32));
    border-radius: 4px;
    padding: 3px 6px;
    font-size: 12px;
    font-weight: 500;
    max-width: 130px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .repo-section-bar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 8px;
    background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.08));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    font-size: 11.5px;
    font-weight: 600;
  }
  .repo-card-active {
    border-color: var(--vscode-focusBorder, #3574f0) !important;
  }
  .branch-pill:hover { filter: brightness(1.08); }
  .branch-pill.in-branches {
    box-shadow: 0 0 0 1px var(--vscode-focusBorder, #3574f0);
  }
  .sync-wrap {
    position: relative;
    display: none;
  }
  .sync-inline {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .context-bar.is-narrow .sync-inline {
    display: none;
  }
  .context-bar.is-narrow .sync-wrap {
    display: inline-block;
  }
  .sync-btn {
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.14));
    color: var(--vscode-foreground);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
    border-radius: 4px;
    padding: 3px 7px;
    font-size: 11.5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    white-space: nowrap;
  }
  .sync-btn:hover {
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.22));
  }
  .sync-menu {
    display: none;
    position: absolute;
    right: 0;
    top: calc(100% + 4px);
    min-width: 146px;
    padding: 4px;
    border-radius: 6px;
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
    color: var(--vscode-menu-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-menu-border, rgba(128,128,128,0.32));
    box-shadow: 0 6px 16px rgba(0,0,0,0.2);
    z-index: 100;
  }
  .sync-menu.open { display: block; }
  .sync-menu-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
    user-select: none;
  }
  .sync-menu-item:hover {
    background: var(--vscode-menu-selectionBackground, #3574f0);
    color: var(--vscode-menu-selectionForeground, #fff);
  }
  .sync-count {
    font-size: 11px;
    opacity: 0.7;
  }

  .pane {
    display: none;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }
  .pane.active { display: flex; }

  /* Commit Pane */
  .toolbar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 5px 6px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    flex-shrink: 0;
  }
  .icon-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--vscode-icon-foreground, var(--vscode-foreground));
    cursor: pointer;
    padding: 3px 6px;
    border-radius: 4px;
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .icon-btn:hover {
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.16));
  }
  .icon-btn.active-mode {
    background: var(--vscode-list-activeSelectionBackground, rgba(53, 116, 240, 0.16));
    color: var(--vscode-textLink-foreground, #1a66d1);
    font-weight: 600;
  }
  .scroll-area {
    flex: 1;
    overflow-y: auto;
    padding: 6px 4px 12px;
  }
  .conflict-box {
    margin: 4px 6px 8px;
    padding: 8px;
    border-radius: 5px;
    border: 1px solid rgba(241, 76, 76, 0.5);
    background: rgba(241, 76, 76, 0.1);
  }
  .conflict-title {
    font-weight: 600;
    color: var(--vscode-errorForeground, #c93b3b);
    margin-bottom: 6px;
    font-size: 12px;
  }
  .conflict-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 3px 0;
  }
  .conflict-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
  }
  .merge-btn {
    background: #c94f4f;
    color: #fff;
    border: none;
    border-radius: 3px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .merge-btn:hover { background: #e05d5d; }
  .group-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 4px;
    background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.12));
    font-weight: 600;
    margin: 0 4px 4px;
    user-select: none;
  }
  .tree-row {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 6px;
    border-radius: 3px;
    cursor: pointer;
    user-select: none;
  }
  .tree-row:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.13));
  }
  .chevron {
    width: 12px;
    text-align: center;
    font-size: 10px;
    opacity: 0.7;
    flex-shrink: 0;
  }
  .label {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .compact-sep {
    opacity: 0.45;
    margin: 0 2px;
  }
  .list-dir {
    opacity: 0.58;
    font-size: 11.5px;
    margin-left: 6px;
  }
  .status-badge {
    font-size: 11px;
    font-weight: 700;
    width: 16px;
    text-align: center;
    flex-shrink: 0;
  }
  .st-modified { color: #2b7de9; }
  .st-added, .st-untracked { color: #2e8b57; }
  .st-deleted { color: #8c8c8c; text-decoration: line-through; }
  .st-renamed { color: #b58900; }
  .st-conflicted { color: var(--vscode-errorForeground, #c93b3b); }
  .empty {
    padding: 24px 12px;
    text-align: center;
    opacity: 0.6;
    font-size: 12px;
  }
  .commit-footer {
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: var(--vscode-sideBar-background);
    flex-shrink: 0;
  }
  .commit-options {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
  }
  .amend-label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    user-select: none;
  }
  .history-select {
    background: var(--vscode-dropdown-background);
    color: var(--vscode-dropdown-foreground);
    border: 1px solid var(--vscode-dropdown-border, rgba(128,128,128,0.3));
    border-radius: 3px;
    padding: 2px 4px;
    font-size: 11px;
    max-width: 140px;
  }
  textarea {
    width: 100%;
    min-height: 74px;
    resize: vertical;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
    border-radius: 4px;
    padding: 7px 8px;
    font-family: var(--vscode-font-family);
    font-size: 12.5px;
    outline: none;
  }
  textarea:focus { border-color: var(--vscode-focusBorder, #3574f0); }
  .btn-row { display: flex; gap: 6px; }
  .btn-primary {
    background: #3574f0;
    color: #fff;
    border: 1px solid #3574f0;
    border-radius: 4px;
    padding: 6px 14px;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn-primary:hover { background: #2c68dc; }
  .btn-primary:disabled, .btn-secondary:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-secondary {
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.16));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
    border-radius: 4px;
    padding: 6px 12px;
    font-size: 12.5px;
    cursor: pointer;
  }
  .btn-secondary:hover {
    background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.28));
  }

  /* Branches Pane */
  .search-bar {
    padding: 8px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    display: flex;
    gap: 6px;
    flex-shrink: 0;
  }
  .search-input {
    flex: 1;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
    border-radius: 4px;
    padding: 5px 8px;
    font-size: 12.5px;
    outline: none;
  }
  .search-input:focus { border-color: var(--vscode-focusBorder, #3574f0); }
  .quick-actions {
    padding: 4px 6px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
    flex-shrink: 0;
  }
  .action-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  .action-item:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.14));
  }
  .section-title {
    font-size: 11px;
    font-weight: 600;
    opacity: 0.65;
    padding: 8px 10px 4px;
    text-transform: uppercase;
    letter-spacing: 0.4px;
  }
  .branch-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 4px;
    cursor: pointer;
    user-select: none;
  }
  .branch-row:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.14));
  }
  .branch-row.selected {
    background: var(--vscode-list-activeSelectionBackground, #3574f0);
    color: var(--vscode-list-activeSelectionForeground, #fff);
  }
  .star {
    cursor: pointer;
    opacity: 0.45;
    font-size: 12px;
    width: 14px;
    text-align: center;
    flex-shrink: 0;
  }
  .star.fav { opacity: 1; color: #d4a017; }
  .meta { font-size: 11px; opacity: 0.65; flex-shrink: 0; }
  .current-tag { color: #d4a017; font-weight: 700; margin-right: 4px; }
  .branch-ctx-menu {
    display: none;
    position: fixed;
    min-width: 210px;
    max-width: 270px;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: 4px;
    border-radius: 6px;
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
    color: var(--vscode-menu-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-menu-border, rgba(128,128,128,0.35));
    box-shadow: 0 6px 18px rgba(0,0,0,0.24);
    z-index: 999;
  }
  .branch-ctx-menu.open { display: block; }
  .sub-item {
    padding: 5px 10px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .sub-item:hover:not(.disabled) {
    background: var(--vscode-menu-selectionBackground, #3574f0);
    color: var(--vscode-menu-selectionForeground, #fff);
  }
  .sub-item.highlight {
    font-weight: 600;
    color: var(--vscode-textLink-foreground, #1a66d1);
  }
  .sub-item.highlight:hover { color: var(--vscode-menu-selectionForeground, #fff); }
  .sub-item.danger { color: var(--vscode-errorForeground, #c93b3b); }
  .sub-item.danger:hover { background: #c93b3b; color: #fff; }
  .sub-item.disabled { opacity: 0.42; cursor: not-allowed; }
  .shortcut { font-size: 11px; opacity: 0.55; }
  .divider {
    height: 1px;
    margin: 4px 4px;
    background: var(--vscode-menu-separatorBackground, rgba(128,128,128,0.22));
  }

  /* Multi-Repo (Subrepo) Pane */
  .subrepo-info {
    padding: 7px 10px;
    font-size: 11.5px;
    opacity: 0.78;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.16));
    background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.06));
  }
  .subrepo-card {
    margin: 8px 8px 0;
    padding: 9px 10px;
    border-radius: 6px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.24));
    background: var(--vscode-editorWidget-background, rgba(128,128,128,0.04));
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .subrepo-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .subrepo-title {
    font-weight: 600;
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .subrepo-remote {
    font-size: 11px;
    opacity: 0.68;
  }
  .subrepo-state {
    font-size: 11px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: 10px;
    flex-shrink: 0;
  }
  .sr-synced { background: rgba(46, 160, 67, 0.16); color: #2e8b57; }
  .sr-ahead { background: rgba(53, 116, 240, 0.16); color: var(--vscode-textLink-foreground, #1a66d1); }
  .sr-behind { background: rgba(210, 153, 34, 0.20); color: #b57c00; }
  .sr-diverged { background: rgba(241, 76, 76, 0.18); color: var(--vscode-errorForeground, #c93b3b); }
  .sr-remote-missing, .sr-unknown { background: rgba(128,128,128,0.18); color: var(--vscode-foreground); }
  .subrepo-commit {
    font-size: 11.5px;
    opacity: 0.78;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .subrepo-actions {
    display: flex;
    gap: 6px;
    margin-top: 2px;
  }
  .subrepo-actions .btn-secondary, .subrepo-actions .btn-primary {
    padding: 4px 10px;
    font-size: 11.5px;
  }
  .icon-btn.icon-only {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 4px;
    flex-shrink: 0;
  }
  .icon-btn.icon-only svg, .btn-icon-primary svg {
    width: 15px;
    height: 15px;
    display: block;
  }
  .btn-icon-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: var(--vscode-button-background, #005fb8);
    color: var(--vscode-button-foreground, #ffffff);
    cursor: pointer;
    flex-shrink: 0;
  }
  .btn-icon-primary:hover:not(:disabled) {
    background: var(--vscode-button-hoverBackground, #0258a8);
  }
  .btn-icon-primary:disabled, .icon-btn.icon-only:disabled {
    opacity: 0.55;
    cursor: wait;
  }
  @keyframes jetSpin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  .is-spinning svg {
    animation: jetSpin 0.9s linear infinite;
  }
</style>
</head>
<body>
<div class="shell">
  <!-- Row 1: Repo Switcher (if multi-repo) + Branch Switcher + Responsive Sync Actions -->
  <div class="context-bar" id="contextBar">
    <select class="repo-select" id="repoSelect" style="display:none;" title="切换当前操作的独立 Git 仓库"></select>
    <button class="branch-pill" id="branchPill" title="点击切换「提交 / 分支」视图">- ▾</button>
    <span class="spacer"></span>
    <!-- Expanded inline buttons (default when sidebar has enough width) -->
    <div class="sync-inline" id="syncInline">
      <button class="sync-btn" id="inlinePull" title="拉取 (git pull)">⬇ 拉取</button>
      <button class="sync-btn" id="inlinePush" title="推送 (git push)">⬆ 推送</button>
      <button class="sync-btn" id="inlineSync" title="同步 (先拉取再推送)">↻ 同步</button>
    </div>
    <!-- Collapsed dropdown (auto-shown when sidebar is dragged narrow) -->
    <div class="sync-wrap" id="syncWrap">
      <button class="sync-btn" id="syncMenuBtn" title="拉取 / 推送 / 同步">⇅ ▾</button>
      <div class="sync-menu" id="syncMenu">
        <div class="sync-menu-item" id="menuPull"><span>⬇ 拉取 (Pull)</span><span class="sync-count" id="pullCount"></span></div>
        <div class="sync-menu-item" id="menuPush"><span>⬆ 推送 (Push)</span><span class="sync-count" id="pushCount"></span></div>
        <div class="divider"></div>
        <div class="sync-menu-item" id="menuSync"><span>↻ 同步 (Sync)</span><span class="sync-count" id="syncCount"></span></div>
        <div class="divider" id="menuSubrepoDivider"></div>
        <div class="sync-menu-item" id="menuSubrepos"><span>⇄ 多仓协同同步</span><span class="sync-count" id="menuSubrepoCount"></span></div>
      </div>
    </div>
  </div>

  <!-- Row 2: Full-width Clean Tabs -->
  <div class="top-header">
    <div class="tabs">
      <button class="tab-btn active" id="tabCommit">
        <span>提交</span>
        <span class="tab-badge" id="changeCountBadge" style="display:none;">0</span>
      </button>
      <button class="tab-btn" id="tabBranches">
        <span>分支</span>
      </button>
      <button class="tab-btn" id="tabSubrepos">
        <span>多仓</span>
        <span class="tab-badge" id="subrepoCountBadge" style="display:none;">0</span>
      </button>
      <button class="tab-btn" id="tabDiff" style="display:none;">
        <span>差异</span>
        <span class="tab-badge" id="diffCountBadge">0</span>
      </button>
    </div>
  </div>

  <!-- Pane 1: Commit -->
  <div class="pane active" id="paneCommit">
    <div class="toolbar">
      <button class="icon-btn icon-only" id="btnRefresh" title="刷新状态">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><path d="M13.5 2.5v2.7h-2.7"/></svg>
      </button>
      <button class="icon-btn icon-only" id="btnRevert" title="回滚已勾选的文件">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 5.5H10a3.5 3.5 0 1 1 0 7H6"/><path d="M6.8 3 4.2 5.5 6.8 8"/></svg>
      </button>
      <span class="spacer"></span>
      <button class="icon-btn icon-only active-mode" id="btnModeTree" title="树形视图（自动合并单层路径）">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h4l1 1.3h6v7.7h-11z"/><path d="M5.5 8h5M5.5 10.2h3.5"/></svg>
      </button>
      <button class="icon-btn icon-only" id="btnModeList" title="平铺列表视图">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 4.2h10M3 8h10M3 11.8h10"/></svg>
      </button>
      <button class="icon-btn icon-only" id="btnExpand" title="全部展开 / 折叠目录">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.2 8 3.2l3 3"/><path d="M5 9.8 8 12.8l3-3"/></svg>
      </button>
    </div>

    <div class="scroll-area" id="treeArea">
      <div class="empty">正在加载 Git 状态...</div>
    </div>

    <div class="commit-footer">
      <div class="commit-options">
        <label class="amend-label">
          <input type="checkbox" id="chkAmend" />
          <span>修正 (Amend)</span>
        </label>
        <span class="spacer"></span>
        <select class="history-select" id="historySelect" title="选择最近提交消息">
          <option value="">历史消息...</option>
        </select>
      </div>
      <textarea id="commitMsg" placeholder="提交消息 (${commitShortcutHint})"></textarea>
      <div class="btn-row">
        <button class="btn-primary" id="btnCommit">提交</button>
        <button class="btn-secondary" id="btnCommitPush">提交并推送...</button>
      </div>
    </div>
  </div>

  <!-- Pane 2: Branches -->
  <div class="pane" id="paneBranches">
    <div class="search-bar">
      <input class="search-input" id="searchInput" placeholder="搜索分支和操作..." />
    </div>
    <div class="quick-actions">
      <div class="action-item" id="actHistory"><span>📜 查看提交历史 (Git Log)...</span></div>
      <div class="action-item" id="actFetch"><span>↻ 获取远程分支 (Fetch)</span></div>
      <div class="divider"></div>
      <div class="action-item" id="actNew"><span>＋ 新建分支...</span></div>
      <div class="action-item" id="actRev"><span>🏷 签出标记或修订...</span></div>
    </div>
    <div class="scroll-area" id="branchListArea">
      <div class="empty">正在加载分支...</div>
    </div>
  </div>

  <!-- Pane 3: Multi-Repo Collaboration (Mode A: Subtree + Mode B: Independent Repos) -->
  <div class="pane" id="paneSubrepos">
    <div class="scroll-area" style="padding:0 0 14px;">
      <!-- Mode B: Multiple Independent .git Repositories -->
      <div id="indepRepoBlock" style="display:none;">
        <div class="repo-section-bar">
          <span id="indepRepoTitle">独立 Git 仓库</span>
          <span class="spacer"></span>
          <button class="icon-btn icon-only" id="btnPullAllRepos" title="拉取全部独立仓库">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5v8.2"/><path d="M4.8 7.8 8 11l3.2-3.2"/><path d="M3 13.2h10"/></svg>
          </button>
          <button class="icon-btn icon-only" id="btnSyncAllRepos" title="同步全部独立仓库">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><path d="M13.5 2.5v2.7h-2.7"/></svg>
          </button>
        </div>
        <div id="indepRepoListArea" style="padding-bottom:8px;"></div>
      </div>

      <!-- Mode A: Subtree / Sub-directory Remote Sync -->
      <div class="repo-section-bar">
        <span>Subtree 子仓协同</span>
        <span class="spacer"></span>
        <button class="icon-btn icon-only" id="btnFetchSubrepos" title="联网检查所有子仓远端状态 (Fetch)">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><path d="M13.5 2.5v2.7h-2.7"/></svg>
        </button>
        <button class="icon-btn icon-only" id="btnAddSubrepo" title="手动添加子目录与远程仓库的关联">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>
        </button>
        <button class="btn-icon-primary" id="btnPushAllSubrepos" title="安全同步推送全部领先的子仓">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.5V4.2"/><path d="M4.6 7.4 8 4l3.4 3.4"/><path d="M3 13.5h10"/></svg>
        </button>
      </div>
      <div class="subrepo-info" id="subrepoInfo">自动识别子目录与远程仓库映射</div>
      <div id="subrepoListArea">
        <div class="empty">暂无 Subtree 子仓关联，可点击上方「＋」图标添加</div>
      </div>
    </div>
  </div>

  <!-- Pane 4: Branch Diff File Tree (synced with DiffPanel) -->
  <div class="pane" id="paneDiff">
    <div class="repo-section-bar">
      <span id="diffPairLabel" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">差异对比</span>
      <span class="spacer"></span>
      <button class="icon-btn icon-only" id="btnDiffModeTree" title="树形视图">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h4l1 1.3h6v7.7h-11z"/><path d="M5.5 8h5M5.5 10.2h3.5"/></svg>
      </button>
      <button class="icon-btn icon-only" id="btnDiffModeList" title="列表视图">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 4.2h10M3 8h10M3 11.8h10"/></svg>
      </button>
      <button class="icon-btn icon-only" id="btnCloseDiff" title="关闭差异页签">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
      </button>
    </div>
    <div class="search-bar">
      <input class="search-input" id="diffSearchInput" placeholder="过滤差异文件..." />
    </div>
    <div class="scroll-area" id="diffListArea">
      <div class="empty">暂无差异文件</div>
    </div>
  </div>
</div>

<div class="branch-ctx-menu" id="branchCtxMenu"></div>

<script>
  const vscode = acquireVsCodeApi();
  const OS_REVEAL_LABEL = ${JSON.stringify(osRevealLabel)};

  let activeTab = 'commit';
  let fileViewMode = 'tree'; // 'tree' | 'list'
  let isRepo = true;
  let currentBranch = '';
  let allFiles = [];
  let branches = [];
  let subrepos = [];
  let independentRepos = [];
  let diffSession = null;
  let diffViewMode = 'tree';
  let collapsedDiffDirs = new Set();
  let favorites = new Set();
  const busyOps = new Set();

  function runWithBusy(opKey, payload) {
    if (busyOps.has(opKey)) return;
    busyOps.add(opKey);
    updateBusyButtons();
    vscode.postMessage({ ...payload, opKey });
  }

  function updateBusyButtons() {
    const setBtn = (el, opKey, idleText, busyText) => {
      if (!el) return;
      const busy = busyOps.has(opKey);
      el.disabled = busy;
      if (busy) el.textContent = busyText;
      else if (idleText !== null) el.textContent = idleText;
    };
    const setIconBtn = (el, opKey, spin) => {
      if (!el) return;
      const busy = busyOps.has(opKey);
      el.disabled = busy;
      if (spin) el.classList.toggle('is-spinning', busy);
    };
    setBtn(inlinePull, 'pull', null, '⏳ 拉取中...');
    setBtn(inlinePush, 'pushCurrent', null, '⏳ 推送中...');
    setBtn(inlineSync, 'syncCurrent', '↻ 同步', '⏳ 同步中...');
    setIconBtn(document.getElementById('btnFetchSubrepos'), 'fetchSubrepos', true);
    setIconBtn(document.getElementById('btnPushAllSubrepos'), 'pushAllSubrepos', false);
    renderSubrepos();
  }

  let checkedSet = new Set();
  let collapsedDirs = new Set();
  let initializedSelection = false;

  let selectedBranchKey = null;
  let collapsedBranchFolders = new Set();

  const contextBar = document.getElementById('contextBar');
  const inlinePull = document.getElementById('inlinePull');
  const inlinePush = document.getElementById('inlinePush');
  const inlineSync = document.getElementById('inlineSync');
  const repoSelect = document.getElementById('repoSelect');
  const indepRepoBlock = document.getElementById('indepRepoBlock');
  const indepRepoTitle = document.getElementById('indepRepoTitle');
  const indepRepoListArea = document.getElementById('indepRepoListArea');
  const tabCommit = document.getElementById('tabCommit');
  const tabBranches = document.getElementById('tabBranches');
  const tabSubrepos = document.getElementById('tabSubrepos');
  const subrepoCountBadge = document.getElementById('subrepoCountBadge');
  const tabDiff = document.getElementById('tabDiff');
  const diffCountBadge = document.getElementById('diffCountBadge');
  const paneDiff = document.getElementById('paneDiff');
  const diffPairLabel = document.getElementById('diffPairLabel');
  const diffSearchInput = document.getElementById('diffSearchInput');
  const diffListArea = document.getElementById('diffListArea');
  const btnDiffModeTree = document.getElementById('btnDiffModeTree');
  const btnDiffModeList = document.getElementById('btnDiffModeList');
  const changeCountBadge = document.getElementById('changeCountBadge');
  const syncWrap = document.getElementById('syncWrap');
  const syncMenuBtn = document.getElementById('syncMenuBtn');
  const syncMenu = document.getElementById('syncMenu');
  const pullCount = document.getElementById('pullCount');
  const pushCount = document.getElementById('pushCount');
  const syncCount = document.getElementById('syncCount');
  const menuSubrepoDivider = document.getElementById('menuSubrepoDivider');
  const menuSubrepos = document.getElementById('menuSubrepos');
  const menuSubrepoCount = document.getElementById('menuSubrepoCount');
  const branchPill = document.getElementById('branchPill');
  const paneCommit = document.getElementById('paneCommit');
  const paneBranches = document.getElementById('paneBranches');
  const paneSubrepos = document.getElementById('paneSubrepos');
  const subrepoInfo = document.getElementById('subrepoInfo');
  const subrepoListArea = document.getElementById('subrepoListArea');

  const btnModeTree = document.getElementById('btnModeTree');
  const btnModeList = document.getElementById('btnModeList');
  const btnExpand = document.getElementById('btnExpand');
  const treeArea = document.getElementById('treeArea');
  const chkAmend = document.getElementById('chkAmend');
  const commitMsg = document.getElementById('commitMsg');
  const historySelect = document.getElementById('historySelect');
  const btnCommit = document.getElementById('btnCommit');
  const btnCommitPush = document.getElementById('btnCommitPush');

  const searchInput = document.getElementById('searchInput');
  const branchListArea = document.getElementById('branchListArea');
  const branchCtxMenu = document.getElementById('branchCtxMenu');

  function setActiveTab(tab, focusSearch = false) {
    activeTab = tab;
    tabCommit.classList.toggle('active', tab === 'commit');
    tabBranches.classList.toggle('active', tab === 'branches');
    tabSubrepos.classList.toggle('active', tab === 'subrepos');
    tabDiff.classList.toggle('active', tab === 'diff');
    paneCommit.classList.toggle('active', tab === 'commit');
    paneBranches.classList.toggle('active', tab === 'branches');
    paneSubrepos.classList.toggle('active', tab === 'subrepos');
    paneDiff.classList.toggle('active', tab === 'diff');
    branchPill.classList.toggle('in-branches', tab === 'branches');
    if (tab === 'branches' && focusSearch) {
      setTimeout(() => searchInput.focus(), 30);
    }
  }

  tabCommit.addEventListener('click', () => { setActiveTab('commit'); vscode.postMessage({ type: 'tabActivated', tab: 'commit' }); });
  tabBranches.addEventListener('click', () => { setActiveTab('branches', true); vscode.postMessage({ type: 'tabActivated', tab: 'branches' }); });
  tabSubrepos.addEventListener('click', () => { setActiveTab('subrepos'); vscode.postMessage({ type: 'tabActivated', tab: 'subrepos' }); });
  tabDiff.addEventListener('click', () => setActiveTab('diff'));
  document.getElementById('btnCloseDiff').addEventListener('click', () => {
    vscode.postMessage({ type: 'closeDiffSession' });
    setActiveTab('branches');
  });
  btnDiffModeTree.addEventListener('click', () => { diffViewMode = 'tree'; renderDiffSession(); });
  btnDiffModeList.addEventListener('click', () => { diffViewMode = 'list'; renderDiffSession(); });
  diffSearchInput.addEventListener('input', renderDiffSession);
  menuSubrepos.addEventListener('click', () => {
    syncMenu.classList.remove('open');
    setActiveTab('subrepos');
  });
  document.getElementById('btnFetchSubrepos').addEventListener('click', () => {
    runWithBusy('fetchSubrepos', { type: 'fetchSubrepos' });
  });
  document.getElementById('btnAddSubrepo').addEventListener('click', () => {
    vscode.postMessage({ type: 'addSubrepoMapping' });
  });
  document.getElementById('btnPushAllSubrepos').addEventListener('click', () => {
    runWithBusy('pushAllSubrepos', { type: 'pushAllSubrepos' });
  });
  repoSelect.addEventListener('change', () => {
    if (repoSelect.value) {
      initializedSelection = false;
      vscode.postMessage({ type: 'selectRepo', repoPath: repoSelect.value });
    }
  });
  document.getElementById('btnPullAllRepos').addEventListener('click', () => {
    vscode.postMessage({ type: 'pullAllRepos' });
  });
  document.getElementById('btnSyncAllRepos').addEventListener('click', () => {
    vscode.postMessage({ type: 'syncAllRepos' });
  });
  branchPill.addEventListener('click', () => {
    syncMenu.classList.remove('open');
    setActiveTab(activeTab === 'commit' ? 'branches' : 'commit', activeTab === 'commit');
  });

  syncMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    syncMenu.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (!syncWrap.contains(e.target)) {
      syncMenu.classList.remove('open');
    }
    if (!branchCtxMenu.contains(e.target)) {
      branchCtxMenu.classList.remove('open');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      branchCtxMenu.classList.remove('open');
      syncMenu.classList.remove('open');
    }
  });
  document.getElementById('menuPull').addEventListener('click', () => {
    syncMenu.classList.remove('open');
    vscode.postMessage({ type: 'pull' });
  });
  document.getElementById('menuPush').addEventListener('click', () => {
    syncMenu.classList.remove('open');
    vscode.postMessage({ type: 'pushCurrent' });
  });
  document.getElementById('menuSync').addEventListener('click', () => {
    syncMenu.classList.remove('open');
    vscode.postMessage({ type: 'syncCurrent' });
  });
  inlinePull.addEventListener('click', () => runWithBusy('pull', { type: 'pull' }));
  inlinePush.addEventListener('click', () => runWithBusy('pushCurrent', { type: 'pushCurrent' }));
  inlineSync.addEventListener('click', () => runWithBusy('syncCurrent', { type: 'syncCurrent' }));

  function updateResponsiveSyncBar() {
    const hasRepoPicker = repoSelect.style.display !== 'none';
    const threshold = hasRepoPicker ? 390 : 285;
    const narrow = contextBar.clientWidth < threshold;
    contextBar.classList.toggle('is-narrow', narrow);
    if (!narrow) {
      syncMenu.classList.remove('open');
    }
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(updateResponsiveSyncBar).observe(contextBar);
  }
  window.addEventListener('resize', updateResponsiveSyncBar);
  updateResponsiveSyncBar();

  function updateFileViewModeUI() {
    btnModeTree.classList.toggle('active-mode', fileViewMode === 'tree');
    btnModeList.classList.toggle('active-mode', fileViewMode === 'list');
    btnExpand.style.display = fileViewMode === 'tree' ? '' : 'none';
  }

  btnModeTree.addEventListener('click', () => {
    fileViewMode = 'tree';
    updateFileViewModeUI();
    vscode.postMessage({ type: 'setFileViewMode', mode: 'tree' });
    renderCommitFiles();
  });

  btnModeList.addEventListener('click', () => {
    fileViewMode = 'list';
    updateFileViewModeUI();
    vscode.postMessage({ type: 'setFileViewMode', mode: 'list' });
    renderCommitFiles();
  });

  document.getElementById('btnRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  document.getElementById('btnRevert').addEventListener('click', () => {
    vscode.postMessage({ type: 'revert', files: Array.from(checkedSet) });
  });
  btnExpand.addEventListener('click', () => {
    if (collapsedDirs.size > 0) {
      collapsedDirs.clear();
    } else {
      const normal = allFiles.filter(f => f.status !== 'conflicted');
      const compact = compactDirTree(buildDirTree(normal));
      collectDirKeys(compact, collapsedDirs);
    }
    renderCommitFiles();
  });

  chkAmend.addEventListener('change', () => {
    if (chkAmend.checked && !commitMsg.value.trim()) {
      vscode.postMessage({ type: 'getLastCommitMessage' });
    }
  });
  historySelect.addEventListener('change', () => {
    if (historySelect.value) {
      commitMsg.value = historySelect.value;
      historySelect.value = '';
    }
  });

  function doCommit(push) {
    const message = commitMsg.value.trim();
    const files = Array.from(checkedSet);
    btnCommit.disabled = true;
    btnCommitPush.disabled = true;
    vscode.postMessage({ type: 'commit', files, message, amend: chkAmend.checked, push });
  }
  btnCommit.addEventListener('click', () => doCommit(false));
  btnCommitPush.addEventListener('click', () => doCommit(true));
  commitMsg.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      doCommit(false);
    }
  });

  document.getElementById('actHistory').addEventListener('click', () => vscode.postMessage({ type: 'openHistory' }));
  document.getElementById('actFetch').addEventListener('click', () => vscode.postMessage({ type: 'fetch' }));
  document.getElementById('actNew').addEventListener('click', () => vscode.postMessage({ type: 'createBranch' }));
  document.getElementById('actRev').addEventListener('click', () => vscode.postMessage({ type: 'checkoutRevision' }));
  searchInput.addEventListener('input', renderBranches);

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'switchTab') {
      setActiveTab(msg.tab, !!msg.focusSearch);
      return;
    }
    if (msg.type === 'diffSession') {
      diffSession = msg.session || null;
      collapsedDiffDirs.clear();
      if (diffSession && diffSession.files && diffSession.files.length > 0) {
        tabDiff.style.display = 'inline-flex';
        diffCountBadge.textContent = String(diffSession.files.length);
        renderDiffSession();
        if (msg.autoFocus) {
          setActiveTab('diff');
        }
      } else {
        tabDiff.style.display = 'none';
        if (activeTab === 'diff') {
          setActiveTab('commit');
        }
      }
      return;
    }
    if (msg.type === 'diffActiveIndex') {
      if (diffSession) {
        diffSession.activeIndex = msg.activeIndex;
        renderDiffSession();
        const activeEl = diffListArea.querySelector('.diff-file-active');
        if (activeEl) {
          activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
      return;
    }
    if (msg.type === 'opDone') {
      if (msg.opKey) busyOps.delete(msg.opKey);
      updateBusyButtons();
      return;
    }
    if (msg.type === 'commitFilesUpdate') {
      allFiles = msg.files || [];
      currentBranch = msg.branch || currentBranch;
      branchPill.textContent = currentBranch + ' ▾';
      const ab = msg.aheadBehind || { ahead: 0, behind: 0 };
      syncMenuBtn.textContent = (ab.behind > 0 || ab.ahead > 0) ? (ab.behind + '↓ ' + ab.ahead + '↑ ▾') : '⇅ ▾';
      inlinePull.textContent = busyOps.has('pull') ? '⏳ 拉取中...' : (ab.behind > 0 ? ('⬇ 拉取 ' + ab.behind) : '⬇ 拉取');
      inlinePush.textContent = busyOps.has('pushCurrent') ? '⏳ 推送中...' : (ab.ahead > 0 ? ('⬆ 推送 ' + ab.ahead) : '⬆ 推送');
      if (allFiles.length > 0) {
        changeCountBadge.textContent = String(allFiles.length);
        changeCountBadge.style.display = 'inline-block';
      } else {
        changeCountBadge.style.display = 'none';
      }
      const normalFiles = allFiles.filter(f => f.status !== 'conflicted');
      const existingPaths = new Set(normalFiles.map(f => f.path));
      for (const p of Array.from(checkedSet)) {
        if (!existingPaths.has(p)) checkedSet.delete(p);
      }
      if (checkedSet.size === 0 && normalFiles.length > 0) {
        for (const f of normalFiles) checkedSet.add(f.path);
      }
      renderCommitFiles();
      return;
    }
    if (msg.type === 'branchesUpdate') {
      currentBranch = msg.branch || currentBranch;
      branchPill.textContent = currentBranch + ' ▾';
      branches = msg.branches || [];
      favorites = new Set(msg.favorites || []);
      renderBranches();
      return;
    }
    if (msg.type === 'subrepoChecking') {
      if (msg.checking) {
        subrepoInfo.textContent = '⏳ 正在联网检查远端子仓更新...';
      } else {
        subrepoInfo.textContent = '当前协同分支: ' + currentBranch + '（识别 ' + subrepos.length + ' 个子目录远程仓）';
      }
      return;
    }
    if (msg.type === 'subrepos') {
      subrepos = msg.subrepos || [];
      const multiCount = independentRepos.length > 1 ? independentRepos.length : subrepos.length;
      subrepoCountBadge.textContent = String(multiCount);
      subrepoCountBadge.style.display = multiCount > 0 ? 'inline-block' : 'none';
      menuSubrepoCount.textContent = multiCount > 0 ? multiCount + ' 个' : '';
      renderSubrepos();
      return;
    }
    if (msg.type === 'state') {
      btnCommit.disabled = false;
      btnCommitPush.disabled = false;
      isRepo = !!msg.isRepo;
      if (msg.fileViewMode === 'list' || msg.fileViewMode === 'tree') {
        fileViewMode = msg.fileViewMode;
        updateFileViewModeUI();
      }
      if (!isRepo) {
        branchPill.textContent = '非 Git 仓库';
        changeCountBadge.style.display = 'none';
        treeArea.innerHTML = '<div class="empty">当前工作区不是 Git 仓库</div>';
        branchListArea.innerHTML = '<div class="empty">当前工作区不是 Git 仓库</div>';
        return;
      }

      currentBranch = msg.branch || 'HEAD';
      branchPill.textContent = currentBranch + ' ▾';
      const ab = msg.aheadBehind || { ahead: 0, behind: 0 };
      if (ab.behind > 0 || ab.ahead > 0) {
        syncMenuBtn.textContent = ab.behind + '↓ ' + ab.ahead + '↑ ▾';
      } else {
        syncMenuBtn.textContent = '⇅ ▾';
      }
      pullCount.textContent = ab.behind > 0 ? ab.behind + '↓' : '';
      pushCount.textContent = ab.ahead > 0 ? ab.ahead + '↑' : '';
      syncCount.textContent = (ab.behind > 0 || ab.ahead > 0) ? (ab.behind + '↓ ' + ab.ahead + '↑') : '';
      inlinePull.textContent = ab.behind > 0 ? ('⬇ 拉取 ' + ab.behind) : '⬇ 拉取';
      inlinePush.textContent = ab.ahead > 0 ? ('⬆ 推送 ' + ab.ahead) : '⬆ 推送';
      inlineSync.textContent = '↻ 同步';
      allFiles = msg.files || [];
      branches = msg.branches || [];
      subrepos = msg.subrepos || [];
      independentRepos = msg.independentRepos || [];
      favorites = new Set(msg.favorites || []);

      // Update top Repo Switcher when multiple independent repos exist
      if (independentRepos.length > 1) {
        repoSelect.style.display = '';
        repoSelect.innerHTML = '';
        for (const r of independentRepos) {
          const opt = document.createElement('option');
          opt.value = r.path;
          opt.textContent = r.name + (r.changeCount > 0 ? ' (' + r.changeCount + ')' : '');
          if (r.isActive) opt.selected = true;
          repoSelect.appendChild(opt);
        }
      } else {
        repoSelect.style.display = 'none';
      }
      updateResponsiveSyncBar();

      const multiCount = independentRepos.length > 1 ? independentRepos.length : subrepos.length;
      subrepoCountBadge.textContent = String(multiCount);
      subrepoCountBadge.style.display = multiCount > 0 ? 'inline-block' : 'none';
      menuSubrepoCount.textContent = multiCount > 0 ? multiCount + ' 个' : '';

      if (allFiles.length > 0) {
        changeCountBadge.textContent = String(allFiles.length);
        changeCountBadge.style.display = 'inline-block';
      } else {
        changeCountBadge.style.display = 'none';
      }

      const normalFiles = allFiles.filter(f => f.status !== 'conflicted');
      const existingPaths = new Set(normalFiles.map(f => f.path));
      if (!initializedSelection) {
        checkedSet = new Set(normalFiles.map(f => f.path));
        initializedSelection = true;
      } else {
        for (const p of Array.from(checkedSet)) {
          if (!existingPaths.has(p)) checkedSet.delete(p);
        }
        if (checkedSet.size === 0 && normalFiles.length > 0) {
          for (const f of normalFiles) checkedSet.add(f.path);
        }
      }

      historySelect.innerHTML = '<option value="">历史消息...</option>';
      for (const m of (msg.recentMessages || [])) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m.length > 36 ? m.slice(0, 36) + '...' : m;
        historySelect.appendChild(opt);
      }

      renderCommitFiles();
      renderBranches();
      renderSubrepos();
    } else if (msg.type === 'lastCommitMessage') {
      if (msg.message && !commitMsg.value.trim()) commitMsg.value = msg.message;
    } else if (msg.type === 'commitSuccess') {
      commitMsg.value = '';
      chkAmend.checked = false;
      btnCommit.disabled = false;
      btnCommitPush.disabled = false;
    } else if (msg.type === 'busy') {
      btnCommit.disabled = !!msg.busy;
      btnCommitPush.disabled = !!msg.busy;
    }
  });

  // ===== Compact Folder Tree Builder (matches Screenshot 2!) =====
  function buildDirTree(files) {
    const root = { segments: [], path: '', dirs: new Map(), files: [] };
    for (const f of files) {
      const parts = f.path.split('/');
      let cur = root;
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        acc = acc ? acc + '/' + part : part;
        if (!cur.dirs.has(part)) {
          cur.dirs.set(part, { segments: [part], path: acc, dirs: new Map(), files: [] });
        }
        cur = cur.dirs.get(part);
      }
      cur.files.push(f);
    }
    return root;
  }

  function compactDirTree(node) {
    const newDirs = new Map();
    for (const [, child] of node.dirs) {
      let cur = child;
      const segs = [...cur.segments];
      while (cur.files.length === 0 && cur.dirs.size === 1) {
        const onlyChild = cur.dirs.values().next().value;
        segs.push(...onlyChild.segments);
        cur = onlyChild;
      }
      const compacted = compactDirTree(cur);
      compacted.segments = segs;
      newDirs.set(compacted.path, compacted);
    }
    return {
      segments: node.segments,
      path: node.path,
      dirs: newDirs,
      files: node.files
    };
  }

  function collectDirKeys(node, outSet) {
    for (const d of node.dirs.values()) {
      outSet.add(d.path);
      collectDirKeys(d, outSet);
    }
  }

  function collectPaths(node) {
    const out = node.files.map(f => f.path);
    for (const d of node.dirs.values()) out.push(...collectPaths(d));
    return out;
  }

  function statusLetter(st) {
    switch (st) {
      case 'modified': return 'M';
      case 'added': return 'A';
      case 'deleted': return 'D';
      case 'renamed': return 'R';
      case 'untracked': return 'U';
      case 'conflicted': return '!';
      default: return 'M';
    }
  }

  let lastOpenDiffPath = '';
  let lastOpenDiffTime = 0;
  function openCommitFileDiff(filePath) {
    const now = Date.now();
    if (filePath === lastOpenDiffPath && now - lastOpenDiffTime < 450) {
      return;
    }
    lastOpenDiffPath = filePath;
    lastOpenDiffTime = now;
    vscode.postMessage({ type: 'openDiff', path: filePath });
  }

  function renderCommitFiles() {
    treeArea.innerHTML = '';
    const conflicts = allFiles.filter(f => f.status === 'conflicted');
    const normal = allFiles.filter(f => f.status !== 'conflicted');

    if (conflicts.length > 0) {
      const box = document.createElement('div');
      box.className = 'conflict-box';
      const title = document.createElement('div');
      title.className = 'conflict-title';
      title.textContent = '⚠ 合并冲突 (' + conflicts.length + ')';
      box.appendChild(title);

      for (const cf of conflicts) {
        const row = document.createElement('div');
        row.className = 'conflict-row';
        const name = document.createElement('span');
        name.className = 'conflict-name';
        name.title = cf.path;
        name.textContent = cf.path;
        const btn = document.createElement('button');
        btn.className = 'merge-btn';
        btn.textContent = '三方合并';
        btn.addEventListener('click', () => vscode.postMessage({ type: 'openMerge', path: cf.path }));
        row.appendChild(name);
        row.appendChild(btn);
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFileContextMenu(e.clientX, e.clientY, {
            path: cf.path,
            isDir: false,
            isDeleted: false,
            isConflicted: true,
            allowRevert: false
          });
        });
        box.appendChild(row);
      }
      treeArea.appendChild(box);
    }

    const header = document.createElement('div');
    header.className = 'group-header';
    const rootChk = document.createElement('input');
    rootChk.type = 'checkbox';
    rootChk.checked = normal.length > 0 && checkedSet.size === normal.length;
    rootChk.indeterminate = checkedSet.size > 0 && checkedSet.size < normal.length;
    rootChk.addEventListener('change', () => {
      checkedSet = rootChk.checked ? new Set(normal.map(f => f.path)) : new Set();
      renderCommitFiles();
    });
    const hText = document.createElement('span');
    hText.textContent = '更改 (' + normal.length + ')';
    header.appendChild(rootChk);
    header.appendChild(hText);
    treeArea.appendChild(header);

    if (normal.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '工作区很干净，没有待提交的更改';
      treeArea.appendChild(empty);
      return;
    }

    if (fileViewMode === 'list') {
      const sorted = [...normal].sort((a, b) => a.path.localeCompare(b.path));
      for (const file of sorted) {
        const parts = file.path.split('/');
        const fileName = parts.pop();
        const dirPath = parts.join('/');

        const row = document.createElement('div');
        row.className = 'tree-row';
        row.style.paddingLeft = '10px';

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = checkedSet.has(file.path);
        chk.addEventListener('click', (e) => e.stopPropagation());
        chk.addEventListener('change', () => {
          if (chk.checked) checkedSet.add(file.path);
          else checkedSet.delete(file.path);
          renderCommitFiles();
        });

        const label = document.createElement('span');
        label.className = 'label';
        label.title = file.path;
        label.innerHTML = '<span class="st-' + file.status + '">' + esc(fileName) + '</span>'
          + (dirPath ? '<span class="list-dir">' + esc(dirPath) + '</span>' : '');

        const badge = document.createElement('span');
        badge.className = 'status-badge st-' + file.status;
        badge.textContent = statusLetter(file.status);

        row.addEventListener('click', () => openCommitFileDiff(file.path));
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFileContextMenu(e.clientX, e.clientY, {
            path: file.path,
            isDir: false,
            isDeleted: file.status === 'deleted',
            isConflicted: false,
            allowRevert: true
          });
        });

        row.appendChild(chk);
        row.appendChild(label);
        row.appendChild(badge);
        treeArea.appendChild(row);
      }
      return;
    }

    const compactTree = compactDirTree(buildDirTree(normal));
    renderCommitTreeNode(compactTree, 0);
  }

  function renderCommitTreeNode(node, depth) {
    const dirs = Array.from(node.dirs.values()).sort((a, b) => a.path.localeCompare(b.path));
    for (const dir of dirs) {
      const paths = collectPaths(dir);
      const checkedCount = paths.filter(p => checkedSet.has(p)).length;
      const isCollapsed = collapsedDirs.has(dir.path);

      const row = document.createElement('div');
      row.className = 'tree-row';
      row.style.paddingLeft = (6 + depth * 12) + 'px';

      const chev = document.createElement('span');
      chev.className = 'chevron';
      chev.textContent = isCollapsed ? '▸' : '▾';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = checkedCount === paths.length && paths.length > 0;
      chk.indeterminate = checkedCount > 0 && checkedCount < paths.length;
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        for (const p of paths) {
          if (chk.checked) checkedSet.add(p);
          else checkedSet.delete(p);
        }
        renderCommitFiles();
      });

      const label = document.createElement('span');
      label.className = 'label';
      label.title = dir.path;
      label.innerHTML = dir.segments.map(s => esc(s)).join('<span class="compact-sep">/</span>');

      row.addEventListener('click', () => {
        if (isCollapsed) collapsedDirs.delete(dir.path);
        else collapsedDirs.add(dir.path);
        renderCommitFiles();
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openFileContextMenu(e.clientX, e.clientY, {
          path: dir.path,
          isDir: true,
          filePaths: paths,
          allowRevert: true
        });
      });

      row.appendChild(chev);
      row.appendChild(chk);
      row.appendChild(label);
      treeArea.appendChild(row);

      if (!isCollapsed) {
        renderCommitTreeNode(dir, depth + 1);
      }
    }

    const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const file of files) {
      const fileName = file.path.split('/').pop();
      const row = document.createElement('div');
      row.className = 'tree-row';
      row.style.paddingLeft = (18 + depth * 12) + 'px';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = checkedSet.has(file.path);
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        if (chk.checked) checkedSet.add(file.path);
        else checkedSet.delete(file.path);
        renderCommitFiles();
      });

      const label = document.createElement('span');
      label.className = 'label st-' + file.status;
      label.title = file.path;
      label.textContent = fileName;

      const badge = document.createElement('span');
      badge.className = 'status-badge st-' + file.status;
      badge.textContent = statusLetter(file.status);

      row.addEventListener('click', () => vscode.postMessage({ type: 'openDiff', path: file.path }));
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openFileContextMenu(e.clientX, e.clientY, {
          path: file.path,
          isDir: false,
          isDeleted: file.status === 'deleted',
          isConflicted: false,
          allowRevert: true
        });
      });

      row.appendChild(chk);
      row.appendChild(label);
      row.appendChild(badge);
      treeArea.appendChild(row);
    }
  }

  // ===== Branches Tab Renderer =====
  function buildBranchFolderTree(items) {
    const root = { name: '', fullPath: '', folders: new Map(), items: [] };
    for (const item of items) {
      const parts = item.name.split('/');
      let cur = root;
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        acc = acc ? acc + '/' + part : part;
        if (!cur.folders.has(part)) {
          cur.folders.set(part, { name: part, fullPath: acc, folders: new Map(), items: [] });
        }
        cur = cur.folders.get(part);
      }
      cur.items.push({ ...item, shortName: parts[parts.length - 1] });
    }
    return root;
  }

  function renderBranches() {
    branchListArea.innerHTML = '';
    const q = searchInput.value.trim().toLowerCase();
    const filtered = q ? branches.filter(b => b.name.toLowerCase().includes(q)) : branches;

    const local = filtered.filter(b => !b.isRemote);
    const remote = filtered.filter(b => b.isRemote);

    const pinned = local.filter(b => b.isCurrent || favorites.has(b.name));
    if (pinned.length > 0 && !q) {
      addSectionTitle('常用 / 收藏');
      for (const b of pinned) renderBranchRow(b, 0, b.name, 'pin:' + b.name);
    }

    addSectionTitle('本地 (' + local.length + ')');
    renderBranchFolderNode(buildBranchFolderTree(local), 0, 'local');

    if (remote.length > 0) {
      addSectionTitle('远程 (' + remote.length + ')');
      renderBranchFolderNode(buildBranchFolderTree(remote), 0, 'remote');
    }
  }

  function addSectionTitle(text) {
    const div = document.createElement('div');
    div.className = 'section-title';
    div.textContent = text;
    branchListArea.appendChild(div);
  }

  function renderBranchFolderNode(node, depth, prefix) {
    const folders = Array.from(node.folders.values()).sort((a, b) => a.name.localeCompare(b.name));
    for (const f of folders) {
      const folderKey = prefix + ':' + f.fullPath;
      const isCollapsed = collapsedBranchFolders.has(folderKey) && !searchInput.value.trim();

      const row = document.createElement('div');
      row.className = 'branch-row';
      row.style.paddingLeft = (8 + depth * 12) + 'px';
      row.innerHTML = '<span style="width:12px;opacity:.7">' + (isCollapsed ? '▸' : '▾') + '</span>'
        + '<span class="label">📁 ' + esc(f.name) + '</span>';
      row.addEventListener('click', () => {
        if (isCollapsed) collapsedBranchFolders.delete(folderKey);
        else collapsedBranchFolders.add(folderKey);
        renderBranches();
      });
      branchListArea.appendChild(row);

      if (!isCollapsed) renderBranchFolderNode(f, depth + 1, prefix);
    }

    for (const b of node.items) {
      renderBranchRow(b, depth, b.shortName || b.name, prefix + ':' + b.name);
    }
  }

  function renderBranchRow(branch, depth, displayName, uniqueKey) {
    const isSelected = selectedBranchKey === uniqueKey;
    const row = document.createElement('div');
    row.className = 'branch-row' + (isSelected ? ' selected' : '');
    row.style.paddingLeft = (8 + depth * 12) + 'px';

    const star = document.createElement('span');
    star.className = 'star' + (favorites.has(branch.name) ? ' fav' : '');
    star.textContent = favorites.has(branch.name) ? '★' : '☆';
    star.title = '收藏置顶';
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: 'toggleFavorite', branch: branch.name });
    });

    const nameSpan = document.createElement('span');
    nameSpan.className = 'label';
    nameSpan.title = branch.name + (branch.subject ? ' — ' + branch.subject : '');
    nameSpan.innerHTML = (branch.isCurrent ? '<span class="current-tag">●</span>' : '') + esc(displayName);

    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = branch.upstream ? branch.upstream : (branch.commitDate || '');

    row.appendChild(star);
    row.appendChild(nameSpan);
    row.appendChild(meta);

    row.addEventListener('click', () => {
      selectedBranchKey = uniqueKey;
      branchCtxMenu.classList.remove('open');
      for (const el of branchListArea.querySelectorAll('.branch-row.selected')) {
        el.classList.remove('selected');
      }
      row.classList.add('selected');
    });

    row.addEventListener('dblclick', (e) => {
      e.preventDefault();
      branchCtxMenu.classList.remove('open');
      if (!branch.isCurrent) {
        vscode.postMessage({ type: 'checkout', branch: branch.name, isRemote: branch.isRemote });
      }
    });

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectedBranchKey = uniqueKey;
      for (const el of branchListArea.querySelectorAll('.branch-row.selected')) {
        el.classList.remove('selected');
      }
      row.classList.add('selected');
      openBranchContextMenu(e.clientX, e.clientY, branch);
    });

    branchListArea.appendChild(row);
  }

  function openFileContextMenu(x, y, opts) {
    branchCtxMenu.innerHTML = '';

    const addItem = (label, onClick, itemOpts = {}) => {
      const item = document.createElement('div');
      item.className = 'sub-item' + (itemOpts.cls ? ' ' + itemOpts.cls : '') + (itemOpts.disabled ? ' disabled' : '');
      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      item.appendChild(textSpan);
      if (!itemOpts.disabled) {
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          branchCtxMenu.classList.remove('open');
          onClick();
        });
      }
      branchCtxMenu.appendChild(item);
    };
    const addDivider = () => {
      const d = document.createElement('div');
      d.className = 'divider';
      branchCtxMenu.appendChild(d);
    };

    if (!opts.isDir) {
      addItem('打开文件 (跳转到源)', () => vscode.postMessage({ type: 'openFile', path: opts.path }), { disabled: !!opts.isDeleted });
      if (opts.isConflicted) {
        addItem('打开三方合并', () => vscode.postMessage({ type: 'openMerge', path: opts.path }), { cls: 'highlight' });
      } else if (typeof opts.diffIndex === 'number') {
        addItem('显示差异 (Diff)', () => {
          diffSession.activeIndex = opts.diffIndex;
          renderDiffSession();
          vscode.postMessage({ type: 'selectDiffSessionFile', index: opts.diffIndex });
        }, { cls: 'highlight' });
      } else {
        addItem('显示差异 (Diff)', () => vscode.postMessage({ type: 'openDiff', path: opts.path }), { cls: 'highlight' });
      }
      addItem('与分支或标签比较...', () => vscode.postMessage({ type: 'compareFileWithBranch', path: opts.path }));
      addItem('显示历史记录', () => vscode.postMessage({ type: 'showFileHistory', path: opts.path }));
      addDivider();
    } else {
      addItem('显示此目录历史记录', () => vscode.postMessage({ type: 'showFileHistory', path: opts.path }));
      addDivider();
    }

    addItem('在资源管理器中定位', () => vscode.postMessage({ type: 'revealInExplorer', path: opts.path }));
    addItem(OS_REVEAL_LABEL, () => vscode.postMessage({ type: 'revealFileInOS', path: opts.path }));

    addDivider();
    addItem('复制相对路径', () => vscode.postMessage({ type: 'copyRelativePath', path: opts.path }));
    addItem('复制绝对路径', () => vscode.postMessage({ type: 'copyFullPath', path: opts.path }));

    if (opts.allowRevert) {
      addDivider();
      if (opts.isDir && Array.isArray(opts.filePaths) && opts.filePaths.length > 0) {
        addItem('回滚此目录下更改 (' + opts.filePaths.length + ')...', () => {
          vscode.postMessage({ type: 'revert', files: opts.filePaths });
        }, { cls: 'danger' });
      } else if (!opts.isDir) {
        addItem('回滚此文件更改...', () => {
          vscode.postMessage({ type: 'revert', files: [opts.path] });
        }, { cls: 'danger' });
        if (!opts.isDeleted) {
          addItem('删除文件...', () => {
            vscode.postMessage({ type: 'deleteFile', path: opts.path });
          }, { cls: 'danger' });
        }
      }
    }

    branchCtxMenu.classList.add('open');
    const rect = branchCtxMenu.getBoundingClientRect();
    const left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 8));
    const top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 8));
    branchCtxMenu.style.left = left + 'px';
    branchCtxMenu.style.top = top + 'px';
  }

  function openBranchContextMenu(x, y, branch) {
    branchCtxMenu.innerHTML = '';

    const addItem = (label, onClick, opts = {}) => {
      const item = document.createElement('div');
      item.className = 'sub-item' + (opts.cls ? ' ' + opts.cls : '') + (opts.disabled ? ' disabled' : '');
      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      item.appendChild(textSpan);
      if (opts.shortcut) {
        const sc = document.createElement('span');
        sc.className = 'shortcut';
        sc.textContent = opts.shortcut;
        item.appendChild(sc);
      }
      if (!opts.disabled) {
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          branchCtxMenu.classList.remove('open');
          onClick();
        });
      }
      branchCtxMenu.appendChild(item);
    };
    const addDivider = () => {
      const d = document.createElement('div');
      d.className = 'divider';
      branchCtxMenu.appendChild(d);
    };

    if (!branch.isCurrent) {
      addItem('签出', () => vscode.postMessage({ type: 'checkout', branch: branch.name, isRemote: branch.isRemote }));
    }
    addItem("从 '" + branch.name + "' 新建分支...", () => vscode.postMessage({ type: 'createBranch', from: branch.name }));
    if (!branch.isCurrent) {
      addItem("签出并变基到 '" + currentBranch + "'", () => vscode.postMessage({ type: 'checkoutAndRebase', branch: branch.name, isRemote: branch.isRemote }));
      addItem('签出并更新', () => vscode.postMessage({ type: 'checkoutAndUpdate', branch: branch.name, isRemote: branch.isRemote }), { disabled: !branch.isRemote && !branch.upstream });
    }

    addDivider();
    addItem('查看此分支历史 (Git Log)', () => vscode.postMessage({ type: 'showBranchHistory', branch: branch.name }));
    if (!branch.isCurrent) {
      addItem("与 '" + currentBranch + "' 比较", () => vscode.postMessage({ type: 'compareWithCurrent', branch: branch.name }));
    }
    addItem('显示与工作树的差异 (支持 << 合入代码)', () => vscode.postMessage({ type: 'compareWorkingTree', branch: branch.name }), { cls: 'highlight' });

    addDivider();
    if (!branch.isCurrent) {
      addItem("将 '" + currentBranch + "' 变基到 '" + branch.name + "'", () => vscode.postMessage({ type: 'rebase', branch: branch.name }));
      addItem("将 '" + branch.name + "' 合并到 '" + currentBranch + "' 中", () => vscode.postMessage({ type: 'merge', branch: branch.name }));
    }
    addItem("从 '" + branch.name + "' 新建工作树...", () => vscode.postMessage({ type: 'newWorktree', branch: branch.name }));

    if (!branch.isRemote) {
      addDivider();
      addItem('更新', () => vscode.postMessage({ type: 'updateBranch', branch: branch.name, isCurrent: branch.isCurrent, upstream: branch.upstream }), { disabled: !branch.isCurrent && !branch.upstream });
      addItem('推送...', () => vscode.postMessage({ type: 'push', branch: branch.name }));
    }

    addDivider();
    if (!branch.isRemote) {
      addItem('重命名...', () => vscode.postMessage({ type: 'rename', branch: branch.name }), { shortcut: 'F2' });
    }
    if (!branch.isCurrent) {
      addItem(branch.isRemote ? '删除远程分支...' : '删除', () => vscode.postMessage({ type: 'delete', branch: branch.name, isRemote: branch.isRemote }), { cls: 'danger', shortcut: 'Delete' });
    }

    branchCtxMenu.classList.add('open');
    // Measure and clamp within viewport
    const rect = branchCtxMenu.getBoundingClientRect();
    const left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 8));
    const top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 8));
    branchCtxMenu.style.left = left + 'px';
    branchCtxMenu.style.top = top + 'px';
  }

  function renderSubrepos() {
    // 1. Render Independent .git Repositories (Mode B)
    if (independentRepos.length > 1) {
      indepRepoBlock.style.display = '';
      indepRepoTitle.textContent = '独立 Git 仓库 (' + independentRepos.length + ')';
      indepRepoListArea.innerHTML = '';

      for (const r of independentRepos) {
        const card = document.createElement('div');
        card.className = 'subrepo-card' + (r.isActive ? ' repo-card-active' : '');

        const head = document.createElement('div');
        head.className = 'subrepo-head';
        const stateCls = r.conflictCount > 0 ? 'sr-diverged' : (r.changeCount > 0 ? 'sr-ahead' : 'sr-synced');
        const stateText = r.conflictCount > 0
          ? ('冲突 ' + r.conflictCount)
          : (r.changeCount > 0 ? (r.changeCount + ' 个更改') : '干净');
        head.innerHTML =
          '<div><div class="subrepo-title">📦 ' + esc(r.name) + (r.isActive ? ' <span style="font-size:10.5px;color:#3574f0;">(当前)</span>' : '') + '</div>'
          + '<div class="subrepo-remote">分支: ' + esc(r.branch)
          + ((r.behind > 0 || r.ahead > 0) ? (' · ' + r.behind + '↓ ' + r.ahead + '↑') : '') + '</div></div>'
          + '<span class="subrepo-state ' + stateCls + '">' + esc(stateText) + '</span>';

        const actions = document.createElement('div');
        actions.className = 'subrepo-actions';

        const btnSwitch = document.createElement('button');
        btnSwitch.className = r.isActive ? 'btn-secondary' : 'btn-primary';
        btnSwitch.textContent = r.isActive ? '去提交' : '切换管理';
        btnSwitch.addEventListener('click', () => {
          initializedSelection = false;
          vscode.postMessage({ type: 'selectRepo', repoPath: r.path, switchToCommit: true });
        });

        const btnPull = document.createElement('button');
        btnPull.className = 'btn-secondary';
        btnPull.textContent = '⬇ 拉取';
        btnPull.addEventListener('click', () => {
          vscode.postMessage({ type: 'repoPull', repoPath: r.path, repoName: r.name });
        });

        const btnPush = document.createElement('button');
        btnPush.className = 'btn-secondary';
        btnPush.textContent = '⬆ 推送';
        btnPush.addEventListener('click', () => {
          vscode.postMessage({ type: 'repoPush', repoPath: r.path, repoName: r.name });
        });

        const btnSync = document.createElement('button');
        btnSync.className = 'btn-secondary';
        btnSync.textContent = '↻ 同步';
        btnSync.addEventListener('click', () => {
          vscode.postMessage({ type: 'repoSync', repoPath: r.path, repoName: r.name });
        });

        actions.appendChild(btnSwitch);
        actions.appendChild(btnPull);
        actions.appendChild(btnPush);
        actions.appendChild(btnSync);

        card.appendChild(head);
        card.appendChild(actions);
        indepRepoListArea.appendChild(card);
      }
    } else {
      indepRepoBlock.style.display = 'none';
    }

    // 2. Render Subtree Sub-repositories (Mode A)
    subrepoInfo.textContent = '当前协同分支: ' + currentBranch + '（识别 ' + subrepos.length + ' 个子目录远程仓）';
    subrepoListArea.innerHTML = '';

    if (subrepos.length === 0) {
      subrepoListArea.innerHTML = '<div class="empty">未自动检测到子目录远程仓。可在设置 gitJetStyle.subrepoMappings 中手动配置映射。</div>';
      return;
    }

    for (const sr of subrepos) {
      const card = document.createElement('div');
      card.className = 'subrepo-card';

      const head = document.createElement('div');
      head.className = 'subrepo-head';
      head.innerHTML =
        '<div><div class="subrepo-title">📁 ' + esc(sr.prefix) + '</div>'
        + '<div class="subrepo-remote">远程: ' + esc(sr.remote) + ' / ' + esc(sr.branch) + '</div></div>'
        + '<span class="subrepo-state sr-' + esc(sr.state) + '">' + esc(sr.stateLabel) + '</span>';

      const commitDiv = document.createElement('div');
      commitDiv.className = 'subrepo-commit';
      if (sr.remoteCommitHash) {
        commitDiv.title = sr.remoteCommitSubject || '';
        commitDiv.textContent = sr.remoteCommitHash + ' · ' + (sr.remoteCommitAuthor || '') + ' · ' + (sr.remoteCommitDate || '') + ' — ' + (sr.remoteCommitSubject || '');
      } else {
        commitDiv.textContent = '远端尚无 ' + sr.branch + ' 分支，可直接推送创建';
      }

      const actions = document.createElement('div');
      actions.className = 'subrepo-actions';

      const pullKey = 'pull:' + sr.remote;
      const pushKey = 'push:' + sr.remote;
      const isPulling = busyOps.has(pullKey);
      const isPushing = busyOps.has(pushKey);

      const btnPull = document.createElement('button');
      btnPull.className = (sr.state === 'behind' || sr.state === 'diverged') ? 'btn-primary' : 'btn-secondary';
      btnPull.textContent = isPulling ? '⏳ 拉取中...' : '⬇ 拉取合并';
      btnPull.disabled = sr.state === 'remote-missing' || isPulling || isPushing;
      btnPull.addEventListener('click', () => {
        runWithBusy(pullKey, { type: 'pullSubrepo', remote: sr.remote, prefix: sr.prefix });
      });

      const btnPush = document.createElement('button');
      btnPush.className = (sr.state === 'ahead' || sr.state === 'remote-missing') ? 'btn-primary' : 'btn-secondary';
      btnPush.textContent = isPushing ? '⏳ 推送中...' : '⬆ 推送子仓';
      btnPush.disabled = isPulling || isPushing;
      btnPush.addEventListener('click', () => {
        runWithBusy(pushKey, { type: 'pushSubrepo', remote: sr.remote, prefix: sr.prefix });
      });

      const spacer = document.createElement('span');
      spacer.className = 'spacer';

      const btnDiff = document.createElement('button');
      btnDiff.className = 'icon-btn icon-only';
      btnDiff.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5.5h10M10.5 3 13 5.5 10.5 8"/><path d="M13 10.5H3M5.5 8 3 10.5 5.5 13"/></svg>';
      btnDiff.title = '对比本地 ' + sr.prefix + '/ 与 ' + sr.remote + '/' + sr.branch + ' 的差异';
      btnDiff.disabled = sr.state === 'remote-missing' || isPulling || isPushing;
      btnDiff.addEventListener('click', () => {
        vscode.postMessage({ type: 'compareSubrepo', remote: sr.remote, branch: sr.branch });
      });

      const btnRemove = document.createElement('button');
      btnRemove.className = 'icon-btn icon-only';
      btnRemove.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
      btnRemove.title = '解除此子仓关联';
      btnRemove.addEventListener('click', () => {
        vscode.postMessage({ type: 'removeSubrepoMapping', remote: sr.remote, prefix: sr.prefix });
      });

      actions.appendChild(btnPull);
      actions.appendChild(btnPush);
      actions.appendChild(spacer);
      actions.appendChild(btnDiff);
      actions.appendChild(btnRemove);

      card.appendChild(head);
      card.appendChild(commitDiv);
      card.appendChild(actions);
      subrepoListArea.appendChild(card);
    }
  }

  function renderDiffSession() {
    btnDiffModeTree.classList.toggle('active-mode', diffViewMode === 'tree');
    btnDiffModeList.classList.toggle('active-mode', diffViewMode === 'list');
    diffListArea.innerHTML = '';

    if (!diffSession || !diffSession.files || diffSession.files.length === 0) {
      diffListArea.innerHTML = '<div class="empty">暂无差异文件</div>';
      return;
    }

    diffPairLabel.textContent = diffSession.currentLabel + ' ↔ ' + diffSession.targetRef;
    diffPairLabel.title = diffPairLabel.textContent;

    const q = diffSearchInput.value.trim().toLowerCase();
    const indexedFiles = diffSession.files
      .map((f, idx) => ({ ...f, origIndex: idx }))
      .filter((f) => !q || f.path.toLowerCase().includes(q));

    if (indexedFiles.length === 0) {
      diffListArea.innerHTML = '<div class="empty">没有匹配的差异文件</div>';
      return;
    }

    const statusToClass = (st) => {
      if (st === 'A') return 'added';
      if (st === 'D') return 'deleted';
      if (st === 'R') return 'renamed';
      return 'modified';
    };

    if (diffViewMode === 'list' || q) {
      for (const f of indexedFiles) {
        const parts = f.path.split('/');
        const name = parts.pop();
        const dir = parts.join('/');
        const isActive = f.origIndex === diffSession.activeIndex;

        const row = document.createElement('div');
        row.className = 'tree-row' + (isActive ? ' branch-row selected diff-file-active' : '');
        row.style.paddingLeft = '10px';
        row.innerHTML =
          '<span class="label" title="' + esc(f.path) + '"><span class="' + (isActive ? '' : 'st-' + statusToClass(f.status)) + '">' + esc(name) + '</span>'
          + (dir ? '<span class="list-dir">' + esc(dir) + '</span>' : '') + '</span>'
          + '<span class="status-badge ' + (isActive ? '' : 'st-' + statusToClass(f.status)) + '">' + esc(f.status) + '</span>';
        row.addEventListener('click', () => {
          diffSession.activeIndex = f.origIndex;
          renderDiffSession();
          vscode.postMessage({ type: 'selectDiffSessionFile', index: f.origIndex });
        });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFileContextMenu(e.clientX, e.clientY, {
            path: f.path,
            isDir: false,
            isDeleted: f.status === 'D',
            diffIndex: f.origIndex,
            allowRevert: false
          });
        });
        diffListArea.appendChild(row);
      }
      return;
    }

    // Compact folder tree for diff files
    const tree = compactDirTree(buildDirTree(indexedFiles));
    const renderDiffTreeNode = (node, depth) => {
      const dirs = Array.from(node.dirs.values()).sort((a, b) => a.path.localeCompare(b.path));
      for (const dir of dirs) {
        const isCollapsed = collapsedDiffDirs.has(dir.path);
        const row = document.createElement('div');
        row.className = 'tree-row';
        row.style.paddingLeft = (6 + depth * 12) + 'px';
        row.innerHTML =
          '<span class="chevron">' + (isCollapsed ? '▸' : '▾') + '</span>'
          + '<span class="label" title="' + esc(dir.path) + '">' + dir.segments.map(s => esc(s)).join('<span class="compact-sep">/</span>') + '</span>';
        row.addEventListener('click', () => {
          if (isCollapsed) collapsedDiffDirs.delete(dir.path);
          else collapsedDiffDirs.add(dir.path);
          renderDiffSession();
        });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFileContextMenu(e.clientX, e.clientY, {
            path: dir.path,
            isDir: true,
            allowRevert: false
          });
        });
        diffListArea.appendChild(row);
        if (!isCollapsed) renderDiffTreeNode(dir, depth + 1);
      }
      const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
      for (const f of files) {
        const name = f.path.split('/').pop();
        const isActive = f.origIndex === diffSession.activeIndex;
        const row = document.createElement('div');
        row.className = 'tree-row' + (isActive ? ' branch-row selected diff-file-active' : '');
        row.style.paddingLeft = (18 + depth * 12) + 'px';
        row.innerHTML =
          '<span class="label ' + (isActive ? '' : 'st-' + statusToClass(f.status)) + '" title="' + esc(f.path) + '">' + esc(name) + '</span>'
          + '<span class="status-badge ' + (isActive ? '' : 'st-' + statusToClass(f.status)) + '">' + esc(f.status) + '</span>';
        row.addEventListener('click', () => {
          diffSession.activeIndex = f.origIndex;
          renderDiffSession();
          vscode.postMessage({ type: 'selectDiffSessionFile', index: f.origIndex });
        });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFileContextMenu(e.clientX, e.clientY, {
            path: f.path,
            isDir: false,
            isDeleted: f.status === 'D',
            diffIndex: f.origIndex,
            allowRevert: false
          });
        });
        diffListArea.appendChild(row);
      }
    };
    renderDiffTreeNode(tree, 0);
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
