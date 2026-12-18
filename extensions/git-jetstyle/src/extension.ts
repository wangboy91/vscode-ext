import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DiffFileEntry, GitService } from './git/gitService';
import { DiscoveredRepo, discoverGitRepos } from './git/repoDiscovery';
import { SubrepoService } from './git/subrepoService';
import { ComparePanel } from './views/comparePanel';
import { DiffPanel } from './views/diffPanel';
import { HistoryViewProvider } from './views/historyViewProvider';
import { MainViewProvider } from './views/mainViewProvider';
import { MergePanel } from './views/mergePanel';

const ACTIVE_REPO_KEY = 'gitJetStyle.activeRepoPath';

interface VsCodeGitRepo {
  rootUri: vscode.Uri;
  state: { onDidChange: vscode.Event<void> };
}
interface VsCodeGitApi {
  repositories: VsCodeGitRepo[];
  onDidOpenRepository: vscode.Event<VsCodeGitRepo>;
  onDidCloseRepository: vscode.Event<VsCodeGitRepo>;
}
interface VsCodeGitExtensionExports {
  getAPI(version: 1): VsCodeGitApi;
}

export function activate(context: vscode.ExtensionContext): void {
  let discoveredRepos: DiscoveredRepo[] = [];
  let activeRepoPath: string | undefined = context.workspaceState.get<string>(ACTIVE_REPO_KEY);

  const getGitExecutable = (): string =>
    vscode.workspace.getConfiguration('gitJetStyle').get<string>('gitPath', 'git');

  const rescanRepos = (): DiscoveredRepo[] => {
    discoveredRepos = discoverGitRepos(vscode.workspace.workspaceFolders, 2);
    if (discoveredRepos.length === 0) {
      activeRepoPath = undefined;
    } else if (!activeRepoPath || !discoveredRepos.some((r) => r.path === activeRepoPath)) {
      activeRepoPath = discoveredRepos[0].path;
      void context.workspaceState.update(ACTIVE_REPO_KEY, activeRepoPath);
    }
    return discoveredRepos;
  };

  const setActiveRepo = async (repoPath: string): Promise<void> => {
    if (discoveredRepos.some((r) => r.path === repoPath)) {
      activeRepoPath = repoPath;
      await context.workspaceState.update(ACTIVE_REPO_KEY, repoPath);
    }
  };

  const getActiveRepo = (): DiscoveredRepo | undefined => {
    if (discoveredRepos.length === 0) {
      rescanRepos();
    }
    return discoveredRepos.find((r) => r.path === activeRepoPath) || discoveredRepos[0];
  };

  const getGitService = (repoPath?: string): GitService | undefined => {
    const targetPath = repoPath || getActiveRepo()?.path;
    if (!targetPath) {
      return undefined;
    }
    return new GitService(targetPath, getGitExecutable());
  };

  const getSubrepoService = (repoPath?: string): SubrepoService | undefined => {
    const targetPath = repoPath || getActiveRepo()?.path;
    if (!targetPath) {
      return undefined;
    }
    return new SubrepoService(targetPath, getGitExecutable());
  };

  const findRepoForFile = (fsPath: string): DiscoveredRepo | undefined => {
    const norm = path.resolve(fsPath).toLowerCase();
    // Pick the deepest matching repo root
    const matches = discoveredRepos.filter((r) => {
      const rp = r.path.toLowerCase();
      return norm === rp || norm.startsWith(rp + path.sep);
    });
    matches.sort((a, b) => b.path.length - a.path.length);
    return matches[0];
  };

  // Status bar item (JetBrains-style branch trigger)
  const branchStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  branchStatusBar.command = 'gitJetStyle.openBranchesPopup';
  branchStatusBar.tooltip =
    process.platform === 'darwin'
      ? 'Git-JetStyle: 点击切换到分支视图 (⌘+⌥+B)'
      : 'Git-JetStyle: 点击切换到分支视图 (Ctrl+Alt+B)';
  context.subscriptions.push(branchStatusBar);

  const updateStatusBar = async () => {
    const showStatusBar = vscode.workspace
      .getConfiguration('gitJetStyle')
      .get<boolean>('showStatusBarBranch', true);
    if (!showStatusBar) {
      branchStatusBar.hide();
      return;
    }
    rescanRepos();
    const repo = getActiveRepo();
    const git = getGitService(repo?.path);
    if (!repo || !git || !(await git.isGitRepo())) {
      branchStatusBar.hide();
      return;
    }
    const branch = await git.getCurrentBranch();
    branchStatusBar.text =
      discoveredRepos.length > 1
        ? `$(repo) ${repo.name} · $(git-branch) ${branch}`
        : `$(git-branch) ${branch}`;
    branchStatusBar.show();
  };

  let mainProvider: MainViewProvider;
  let historyProvider: HistoryViewProvider;

  const refreshAll = async (includeHistory = true) => {
    rescanRepos();
    const tasks: Promise<unknown>[] = [
      updateStatusBar(),
      mainProvider.refresh()
    ];
    if (includeHistory) {
      tasks.push(historyProvider.refresh());
    }
    await Promise.all(tasks);
  };

  const openDiffWithRef = async (targetRef: string, focusPath?: string) => {
    const repo = getActiveRepo();
    const git = getGitService(repo?.path);
    if (!git) {
      vscode.window.showWarningMessage('请先打开一个包含 Git 仓库的工作区');
      return;
    }

    let entries: DiffFileEntry[];
    let currentBranch = '';
    let matchedSubrepoPrefix: string | undefined;

    // Fast path: clicking a file in Commit panel (HEAD) reuses already-fetched status list (0 full-repo git scans!)
    if (targetRef === 'HEAD') {
      const cached = mainProvider.getCachedCommitDiffInfo();
      if (cached.files.length > 0 && (!focusPath || cached.files.some((e) => e.path === focusPath))) {
        entries = cached.files;
        currentBranch = cached.branch || 'HEAD';
      } else {
        entries = await git.getDiffFilesWithWorkingTree(targetRef);
        const statusFiles = await git.getStatus();
        const existing = new Set(entries.map((e) => e.path));
        for (const sf of statusFiles) {
          if (sf.status === 'untracked' && !existing.has(sf.path)) {
            entries.push({ path: sf.path, status: 'A' });
          }
        }
        currentBranch = await git.getCurrentBranch();
      }
    } else {
      // Detect if targetRef belongs to a Subtree subrepo remote (e.g. vigoai-engine/dev-en -> StoryKnowledgeEngine/)
      const sub = getSubrepoService(repo?.path);
      if (sub) {
        const cfg = vscode.workspace.getConfiguration('gitJetStyle');
        const subrepoMappings = cfg.get<Record<string, string>>('subrepoMappings', {});
        const ignoredRemotes = cfg.get<string[]>('ignoredSubrepoRemotes', []);
        const discovered = await sub.detectSubrepos(subrepoMappings, ignoredRemotes);
        const matched = discovered.find((d) => targetRef.startsWith(`${d.remote}/`));
        if (matched) {
          matchedSubrepoPrefix = matched.prefix;
        }
      }

      entries = matchedSubrepoPrefix
        ? await git.getDiffFilesWithSubtreeWorkingTree(targetRef, matchedSubrepoPrefix)
        : await git.getDiffFilesWithWorkingTree(targetRef);
      currentBranch = await git.getCurrentBranch();
    }

    if (entries.length === 0) {
      const scopeHint = matchedSubrepoPrefix ? ` (${matchedSubrepoPrefix}/)` : '';
      vscode.window.showInformationMessage(`当前工作区${scopeHint}与 '${targetRef}' 完全一致，没有差异`);
      return;
    }

    const startIndex = focusPath
      ? Math.max(0, entries.findIndex((e) => e.path === focusPath))
      : 0;

    if (entries.length > 0) {
      const displayCurrent = matchedSubrepoPrefix ? `${currentBranch} (${matchedSubrepoPrefix})` : currentBranch;
      mainProvider.setDiffSession(displayCurrent, targetRef, entries, startIndex, targetRef !== 'HEAD');
    }

    await DiffPanel.show(
      () => getGitService(repo?.path),
      targetRef,
      entries,
      startIndex,
      () => {
        void refreshAll();
      },
      (activeIdx) => {
        mainProvider.updateActiveDiffIndex(activeIdx);
      }
    );
  };

  const openMergeForFile = async (relativeFilePath?: string, explicitRepoPath?: string) => {
    rescanRepos();
    let repoPath = explicitRepoPath || getActiveRepo()?.path;
    let targetPath = relativeFilePath;

    if (!targetPath) {
      const activeUri = vscode.window.activeTextEditor?.document.uri;
      if (activeUri && activeUri.scheme === 'file') {
        const matchedRepo = findRepoForFile(activeUri.fsPath);
        if (matchedRepo) {
          repoPath = matchedRepo.path;
        }
        if (repoPath) {
          targetPath = path.relative(repoPath, activeUri.fsPath).replace(/\\/g, '/');
        }
      } else if (repoPath) {
        const git = getGitService(repoPath);
        if (git) {
          const status = await git.getStatus();
          const conflicts = status.filter((f) => f.status === 'conflicted');
          if (conflicts.length === 1) {
            targetPath = conflicts[0].path;
          } else if (conflicts.length > 1) {
            const picked = await vscode.window.showQuickPick(
              conflicts.map((c) => c.path),
              { placeHolder: '选择要进行三方合并的冲突文件' }
            );
            targetPath = picked;
          }
        }
      }
    }

    if (!repoPath || !targetPath) {
      vscode.window.showInformationMessage('未找到冲突文件，请先打开一个文件再点击三方合并');
      return;
    }

    await MergePanel.open(targetPath, () => getGitService(repoPath), () => {
      void refreshAll();
    });
  };

  mainProvider = new MainViewProvider(
    context,
    getGitService,
    getSubrepoService,
    () => ({ repos: rescanRepos(), activeRepoPath: getActiveRepo()?.path }),
    async (repoPath: string) => {
      await setActiveRepo(repoPath);
      await refreshAll();
    },
    {
      onOpenFileDiff: (filePath) => {
        void openDiffWithRef('HEAD', filePath);
      },
      onOpenFileDiffWithRef: (targetRef, filePath) => {
        void openDiffWithRef(targetRef, filePath);
      },
      onSelectDiffSessionFile: (index) => {
        void DiffPanel.selectFileByIndex(index);
      },
      onOpenThreeWayMerge: (filePath) => {
        void openMergeForFile(filePath);
      },
      onOpenHistory: () => {
        void historyProvider.openInBottomPanel();
      },
      onShowBranchHistory: (branchName) => {
        void historyProvider.openBranchHistory(branchName);
      },
      onShowFileHistory: (filePath) => {
        void historyProvider.openFileHistory(filePath);
      },
      onCompareWithCurrent: (branchName) => {
        const repo = getActiveRepo();
        void ComparePanel.show(
          branchName,
          () => getGitService(repo?.path),
          (targetRef, filePath) => {
            void openDiffWithRef(targetRef, filePath || undefined);
          },
          () => {
            void refreshAll();
          }
        );
      },
      onCompareWithWorkingTree: (branchName) => {
        void openDiffWithRef(branchName);
      },
      onAfterGitChange: () => {
        void refreshAll();
      }
    }
  );

  historyProvider = new HistoryViewProvider(
    () => getGitService(),
    {
      onCompareCommitWithWorkingTree: (commitHash) => {
        void openDiffWithRef(commitHash);
      },
      onOpenCommitFileDiff: (commitHash, parentHash, files, index) => {
        const repo = getActiveRepo();
        void DiffPanel.show(
          () => getGitService(repo?.path),
          commitHash,
          files,
          index,
          () => {
            void refreshAll();
          },
          undefined,
          parentHash
        );
      },
      onAfterGitChange: () => {
        void refreshAll();
      }
    }
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(MainViewProvider.viewType, mainProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.window.registerWebviewViewProvider(HistoryViewProvider.viewType, historyProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('gitJetStyle.openHistory', () => {
      void historyProvider.openInBottomPanel();
    }),
    vscode.commands.registerCommand('gitJetStyle.openBranchesPopup', () => {
      void mainProvider.focusTab('branches');
    }),
    vscode.commands.registerCommand('gitJetStyle.compareBranchWithWorkingTree', async () => {
      const git = getGitService();
      if (!git) {
        return;
      }
      const branches = await git.getBranches();
      const picked = await vscode.window.showQuickPick(
        branches.map((b) => ({
          label: b.name,
          description: b.isCurrent ? '(当前分支)' : b.commitDate
        })),
        { placeHolder: '选择要与当前工作树比较差异的分支' }
      );
      if (picked) {
        await openDiffWithRef(picked.label);
      }
    }),
    vscode.commands.registerCommand('gitJetStyle.openThreeWayMerge', async (resourceArg?: { resourceUri?: vscode.Uri }) => {
      let relPath: string | undefined;
      let repoPath: string | undefined;
      if (resourceArg?.resourceUri) {
        const matched = findRepoForFile(resourceArg.resourceUri.fsPath);
        repoPath = matched?.path || getActiveRepo()?.path;
        if (repoPath) {
          relPath = path.relative(repoPath, resourceArg.resourceUri.fsPath).replace(/\\/g, '/');
        }
      }
      await openMergeForFile(relPath, repoPath);
    }),
    vscode.commands.registerCommand('gitJetStyle.refresh', () => {
      void refreshAll();
    })
  );

  const NOISY_DIR_SEGMENTS = new Set([
    '.git',
    'node_modules',
    '.cache',
    '__pycache__',
    '.venv',
    'venv',
    '.next',
    '.nuxt',
    '.turbo',
    'coverage',
    '.pytest_cache',
    '.mypy_cache'
  ]);
  const NOISY_EXTENSIONS = [
    '.log',
    '.tmp',
    '.temp',
    '.swp',
    '.swo',
    '.pyc',
    '.pyo',
    '.db-wal',
    '.db-shm',
    '.db-journal',
    '.sqlite-wal',
    '.sqlite-shm',
    '.sqlite-journal',
    '.pid'
  ];
  const isNoisyPath = (fsPath: string): boolean => {
    const repoRoot = getActiveRepo()?.path;
    const rel = repoRoot ? path.relative(repoRoot, fsPath) : fsPath;
    const lower = rel.replace(/\\/g, '/').toLowerCase();
    if (lower.endsWith('/.ds_store') || lower === '.ds_store') {
      return true;
    }
    for (const ext of NOISY_EXTENSIONS) {
      if (lower.endsWith(ext)) {
        return true;
      }
    }
    const parts = lower.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      if (NOISY_DIR_SEGMENTS.has(parts[i])) {
        return true;
      }
    }
    return false;
  };

  let lightRefreshTimer: NodeJS.Timeout | undefined;
  let scheduledFireAt = 0;
  let firstQueuedAt = 0;
  let pendingHistoryRefresh = false;

  const flushLightRefresh = () => {
    lightRefreshTimer = undefined;
    scheduledFireAt = 0;
    firstQueuedAt = 0;
    const refreshHist = pendingHistoryRefresh && historyProvider.isVisible();
    pendingHistoryRefresh = false;
    const tasks: Promise<unknown>[] = [updateStatusBar(), mainProvider.refreshCommitOnly(false)];
    if (refreshHist) {
      tasks.push(historyProvider.refresh());
    }
    void Promise.all(tasks);
  };

  const scheduleLightCommitRefresh = (
    visibleDelayMs = 800,
    hiddenDelayMs = 4000,
    runWhenHiddenWithoutBadge = false,
    alsoRefreshHistory = false
  ) => {
    if (alsoRefreshHistory) {
      pendingHistoryRefresh = true;
    }
    const visible = mainProvider.isVisible();
    if (!visible) {
      mainProvider.markCommitDirty();
      const showBadge = vscode.workspace
        .getConfiguration('gitJetStyle')
        .get<boolean>('showActivityBarBadge', true);
      if (!showBadge && !runWhenHiddenWithoutBadge && !(alsoRefreshHistory && historyProvider.isVisible())) {
        return;
      }
    }
    const now = Date.now();
    if (firstQueuedAt === 0) {
      firstQueuedAt = now;
    }
    // Prevent debounce starvation during continuous file writes (max 2s wait when visible)
    const maxWaitMs = visible ? 2000 : hiddenDelayMs;
    const elapsed = now - firstQueuedAt;
    const baseDelay = visible ? visibleDelayMs : hiddenDelayMs;
    const effectiveDelay = Math.max(0, Math.min(baseDelay, maxWaitMs - elapsed));

    if (effectiveDelay === 0) {
      if (lightRefreshTimer) {
        clearTimeout(lightRefreshTimer);
      }
      flushLightRefresh();
      return;
    }

    const targetTime = now + effectiveDelay;
    if (lightRefreshTimer) {
      if (scheduledFireAt > 0 && scheduledFireAt < targetTime && !visible) {
        return;
      }
      clearTimeout(lightRefreshTimer);
    }
    scheduledFireAt = targetTime;
    lightRefreshTimer = setTimeout(flushLightRefresh, effectiveDelay);
  };
  context.subscriptions.push({
    dispose: () => {
      if (lightRefreshTimer) {
        clearTimeout(lightRefreshTimer);
        lightRefreshTimer = undefined;
      }
    }
  });

  // Low-energy workspace file watcher (reuses VS Code's native watcher, filters noisy dirs/logs in O(1))
  const workspaceWatcher = vscode.workspace.createFileSystemWatcher('**/*');
  const onWorkspaceFileEvent = (uri: vscode.Uri) => {
    if (uri.scheme !== 'file' || isNoisyPath(uri.fsPath)) {
      return;
    }
    scheduleLightCommitRefresh(800, 4000, false, false);
  };
  workspaceWatcher.onDidChange(onWorkspaceFileEvent);
  workspaceWatcher.onDidCreate(onWorkspaceFileEvent);
  workspaceWatcher.onDidDelete(onWorkspaceFileEvent);
  context.subscriptions.push(workspaceWatcher);

  // Direct Node fs.watch on <repo>/.git (bypasses VS Code's default files.watcherExclude for .git!)
  const gitDirWatchers = new Map<string, fs.FSWatcher>();
  const GIT_META_FILES = new Set(['head', 'index', 'merge_head', 'rebase_head', 'cherry_pick_head', 'packed-refs']);
  const syncGitDirWatchers = () => {
    const activePaths = new Set(discoveredRepos.map((r) => r.path));
    for (const [rp, watcher] of gitDirWatchers.entries()) {
      if (!activePaths.has(rp)) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        gitDirWatchers.delete(rp);
      }
    }
    for (const repo of discoveredRepos) {
      if (gitDirWatchers.has(repo.path)) {
        continue;
      }
      const gitDir = path.join(repo.path, '.git');
      try {
        if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) {
          continue;
        }
        const watcher = fs.watch(gitDir, (_eventType, filename) => {
          const name = filename ? String(filename).toLowerCase() : '';
          if (!name || GIT_META_FILES.has(name)) {
            const isRefChange = !name || name === 'head' || name === 'packed-refs' || name.endsWith('_head');
            scheduleLightCommitRefresh(300, 1500, true, isRefChange);
          }
        });
        watcher.on('error', () => {
          // ignore watcher errors on deleted/moved repos
        });
        gitDirWatchers.set(repo.path, watcher);
      } catch {
        // ignore if .git is a gitfile or inaccessible
      }
    }
  };
  context.subscriptions.push({
    dispose: () => {
      for (const watcher of gitDirWatchers.values()) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
      }
      gitDirWatchers.clear();
    }
  });

  // Subscribe to VS Code's built-in `vscode.git` extension events
  const bindBuiltInGitEvents = async () => {
    try {
      const gitExt = vscode.extensions.getExtension<VsCodeGitExtensionExports>('vscode.git');
      if (!gitExt) {
        return;
      }
      const exportsObj = gitExt.isActive ? gitExt.exports : await gitExt.activate();
      const api = exportsObj?.getAPI?.(1);
      if (!api) {
        return;
      }

      const boundRoots = new Set<string>();
      const attachRepo = (repo: VsCodeGitRepo) => {
        const key = repo.rootUri.fsPath.toLowerCase();
        if (boundRoots.has(key)) {
          return;
        }
        boundRoots.add(key);
        context.subscriptions.push(
          repo.state.onDidChange(() => {
            scheduleLightCommitRefresh(500, 2500, false);
          })
        );
      };

      for (const repo of api.repositories) {
        attachRepo(repo);
      }
      context.subscriptions.push(
        api.onDidOpenRepository((repo) => {
          attachRepo(repo);
          void refreshAll(false);
        }),
        api.onDidCloseRepository(() => {
          void refreshAll(false);
        })
      );
    } catch {
      // Built-in git extension may be disabled; native filtered watchers still work cleanly
    }
  };
  void bindBuiltInGitEvents();

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(() => {
      scheduleLightCommitRefresh(350, 2000, false);
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        scheduleLightCommitRefresh(400, 2000, false);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      rescanRepos();
      syncGitDirWatchers();
      void refreshAll();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gitJetStyle')) {
        void refreshAll();
      }
    })
  );

  rescanRepos();
  syncGitDirWatchers();
  void updateStatusBar();
}

export function deactivate(): void {
  // nothing to clean up
}
