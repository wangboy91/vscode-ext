import * as path from 'path';
import * as vscode from 'vscode';
import { DiffFileEntry, GitService } from './git/gitService';
import { SubrepoService } from './git/subrepoService';
import { ComparePanel } from './views/comparePanel';
import { DiffPanel } from './views/diffPanel';
import { MainViewProvider } from './views/mainViewProvider';
import { MergePanel } from './views/mergePanel';

export function activate(context: vscode.ExtensionContext): void {
  const getGitService = (): GitService | undefined => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      return undefined;
    }
    const gitPath = vscode.workspace.getConfiguration('gitJetStyle').get<string>('gitPath', 'git');
    return new GitService(folder.uri.fsPath, gitPath);
  };

  const getSubrepoService = (): SubrepoService | undefined => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      return undefined;
    }
    const gitPath = vscode.workspace.getConfiguration('gitJetStyle').get<string>('gitPath', 'git');
    return new SubrepoService(folder.uri.fsPath, gitPath);
  };

  // Status bar item (JetBrains-style branch trigger)
  const branchStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  branchStatusBar.command = 'gitJetStyle.openBranchesPopup';
  branchStatusBar.tooltip = 'Git-JetStyle: 点击切换到分支视图 (Ctrl+Alt+B)';
  context.subscriptions.push(branchStatusBar);

  const updateStatusBar = async () => {
    const showStatusBar = vscode.workspace
      .getConfiguration('gitJetStyle')
      .get<boolean>('showStatusBarBranch', true);
    if (!showStatusBar) {
      branchStatusBar.hide();
      return;
    }
    const git = getGitService();
    if (!git || !(await git.isGitRepo())) {
      branchStatusBar.hide();
      return;
    }
    const branch = await git.getCurrentBranch();
    branchStatusBar.text = `$(git-branch) ${branch}`;
    branchStatusBar.show();
  };

  let mainProvider: MainViewProvider;

  const refreshAll = async () => {
    await Promise.all([
      updateStatusBar(),
      mainProvider.refresh()
    ]);
  };

  const openDiffWithRef = async (targetRef: string, focusPath?: string) => {
    const git = getGitService();
    if (!git) {
      vscode.window.showWarningMessage('请先打开一个包含 Git 仓库的工作区');
      return;
    }

    let entries: DiffFileEntry[] = await git.getDiffFilesWithWorkingTree(targetRef);

    // When clicking a file in Commit panel (targetRef === 'HEAD'), also include untracked files
    if (targetRef === 'HEAD') {
      const statusFiles = await git.getStatus();
      const existing = new Set(entries.map((e) => e.path));
      for (const sf of statusFiles) {
        if (sf.status === 'untracked' && !existing.has(sf.path)) {
          entries.push({ path: sf.path, status: 'A' });
        }
      }
    }

    const startIndex = focusPath
      ? Math.max(0, entries.findIndex((e) => e.path === focusPath))
      : 0;

    await DiffPanel.show(getGitService, targetRef, entries, startIndex, () => {
      void refreshAll();
    });
  };

  const openMergeForFile = async (relativeFilePath?: string) => {
    const git = getGitService();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!git || !root) {
      vscode.window.showWarningMessage('请先打开一个包含 Git 仓库的工作区');
      return;
    }

    let targetPath = relativeFilePath;
    if (!targetPath) {
      const activeUri = vscode.window.activeTextEditor?.document.uri;
      if (activeUri && activeUri.scheme === 'file') {
        targetPath = path.relative(root, activeUri.fsPath).replace(/\\/g, '/');
      } else {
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

    if (!targetPath) {
      vscode.window.showInformationMessage('未找到冲突文件，请先打开一个文件再点击三方合并');
      return;
    }

    await MergePanel.open(targetPath, getGitService, () => {
      void refreshAll();
    });
  };

  mainProvider = new MainViewProvider(context, getGitService, getSubrepoService, {
    onOpenFileDiff: (filePath) => {
      void openDiffWithRef('HEAD', filePath);
    },
    onOpenThreeWayMerge: (filePath) => {
      void openMergeForFile(filePath);
    },
    onCompareWithCurrent: (branchName) => {
      void ComparePanel.show(
        branchName,
        getGitService,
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
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(MainViewProvider.viewType, mainProvider, {
      webviewOptions: { retainContextWhenHidden: true }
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
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      let relPath: string | undefined;
      if (resourceArg?.resourceUri && root) {
        relPath = path.relative(root, resourceArg.resourceUri.fsPath).replace(/\\/g, '/');
      }
      await openMergeForFile(relPath);
    }),
    vscode.commands.registerCommand('gitJetStyle.refresh', () => {
      void refreshAll();
    })
  );

  // Debounced file watcher to keep views fresh automatically
  let refreshTimer: NodeJS.Timeout | undefined;
  const scheduleRefresh = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
    }
    refreshTimer = setTimeout(() => {
      void refreshAll();
    }, 500);
  };

  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  watcher.onDidChange(scheduleRefresh);
  watcher.onDidCreate(scheduleRefresh);
  watcher.onDidDelete(scheduleRefresh);
  context.subscriptions.push(
    watcher,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gitJetStyle')) {
        void refreshAll();
      }
    })
  );

  void updateStatusBar();
}

export function deactivate(): void {
  // nothing to clean up
}
