import * as vscode from 'vscode';
import { DiffFileEntry, GitService } from '../git/gitService';

export interface HistoryCallbacks {
  onCompareCommitWithWorkingTree: (commitHash: string) => void;
  onOpenCommitFileDiff: (commitHash: string, parentHash: string, files: DiffFileEntry[], index: number) => void;
  onAfterGitChange: () => void;
}

export class HistoryViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'gitJetStyle.historyView';
  private view?: vscode.WebviewView;
  private editorPanel?: vscode.WebviewPanel;
  private currentBranchFilter = '__ALL__';
  private currentQuery = '';
  private currentFilePath = '';
  private currentLimit = 120;

  constructor(
    private readonly getGitService: () => GitService | undefined,
    private readonly callbacks: HistoryCallbacks
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.getHtml(false);
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.refresh();
      }
    });
    this.bindMessages(webviewView.webview);
  }

  isVisible(): boolean {
    return Boolean(this.view?.visible || this.editorPanel?.visible);
  }

  async openBranchHistory(branchName: string): Promise<void> {
    this.currentBranchFilter = branchName || '__ALL__';
    this.currentFilePath = '';
    this.currentQuery = '';
    this.currentLimit = 120;
    await this.openInBottomPanel();
  }

  async openFileHistory(filePath: string): Promise<void> {
    this.currentFilePath = filePath.replace(/\\/g, '/');
    this.currentBranchFilter = '__ALL__';
    this.currentQuery = '';
    this.currentLimit = 120;
    await this.openInBottomPanel();
  }

  async openInBottomPanel(): Promise<void> {
    try {
      await vscode.commands.executeCommand('workbench.view.extension.git-jetstyle-history');
      await vscode.commands.executeCommand('gitJetStyle.historyView.focus');
    } catch {
      // ignore and fall back to editor tab below
    }

    if (!this.view) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (!this.view || !this.view.visible) {
      this.openInEditorTab();
      return;
    }

    await this.refresh();
  }

  openInEditorTab(): void {
    if (this.editorPanel) {
      this.editorPanel.reveal(vscode.ViewColumn.Active);
      void this.refresh();
      return;
    }

    this.editorPanel = vscode.window.createWebviewPanel(
      'gitJetStyle.historyEditor',
      'Git-JetStyle: 提交历史 (Git Log)',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.editorPanel.webview.html = this.getHtml(true);
    this.bindMessages(this.editorPanel.webview);
    this.editorPanel.onDidDispose(() => {
      this.editorPanel = undefined;
    });
  }

  private bindMessages(webview: vscode.Webview): void {
    webview.onDidReceiveMessage(async (msg) => {
      const git = this.getGitService();
      if (!git) {
        return;
      }

      try {
        switch (msg.type) {
          case 'ready':
          case 'refresh':
            await this.refresh();
            break;
          case 'openInEditor':
            this.openInEditorTab();
            break;
          case 'filter':
            this.currentBranchFilter = msg.branch || '__ALL__';
            this.currentQuery = msg.query || '';
            this.currentLimit = msg.limit || 120;
            await this.refresh();
            break;
          case 'clearFileFilter':
            this.currentFilePath = '';
            this.currentLimit = 120;
            await this.refresh();
            break;
          case 'loadMore':
            this.currentLimit += 120;
            await this.refresh();
            break;
          case 'selectCommit': {
            const details = await git.getCommitDetails(msg.hash);
            webview.postMessage({
              type: 'commitDetails',
              hash: msg.hash,
              files: details.files,
              body: details.body,
              parentHash: details.parentHash
            });
            break;
          }
          case 'openCommitFile': {
            this.callbacks.onOpenCommitFileDiff(
              msg.commitHash,
              msg.parentHash || '',
              msg.files || [],
              typeof msg.index === 'number' ? msg.index : 0
            );
            break;
          }
          case 'copyHash':
            await vscode.env.clipboard.writeText(msg.hash);
            vscode.window.showInformationMessage(`已复制提交修订号: ${msg.hash}`);
            break;
          case 'cherryPick': {
            try {
              await git.cherryPick(msg.hash);
              vscode.window.showInformationMessage(`拣选 (Cherry-pick) 成功: ${msg.shortHash}`);
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              vscode.window.showWarningMessage(`拣选出现冲突或异常，请在「提交」页签用三方合并解决: ${errMsg}`);
            }
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'checkoutCommit': {
            const confirm = await vscode.window.showWarningMessage(
              `确定要签出修订 '${msg.shortHash}' 吗？（将进入分离 HEAD 状态）`,
              { modal: true },
              '确认签出'
            );
            if (confirm === '确认签出') {
              await git.checkoutRevision(msg.hash);
              vscode.window.showInformationMessage(`已签出修订: ${msg.shortHash}`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'compareWorkingTree':
            this.callbacks.onCompareCommitWithWorkingTree(msg.hash);
            break;
          case 'resetBranch': {
            const modeChoice = await vscode.window.showQuickPick(
              [
                { label: 'Soft (--soft)', description: '保留工作区与暂存区所有修改', mode: 'soft' as const },
                { label: 'Mixed (--mixed)', description: '保留工作区修改，重置暂存区（默认）', mode: 'mixed' as const },
                { label: 'Hard (--hard)', description: '⚠ 丢弃工作区与暂存区所有未提交修改', mode: 'hard' as const }
              ],
              { placeHolder: `将当前分支重置到 ${msg.shortHash} (${msg.subject})` }
            );
            if (!modeChoice) {
              return;
            }
            if (modeChoice.mode === 'hard') {
              const confirm = await vscode.window.showWarningMessage(
                `Hard 重置到 ${msg.shortHash} 会彻底丢弃当前未提交修改，确定继续吗？`,
                { modal: true },
                '确认 Hard 重置'
              );
              if (confirm !== '确认 Hard 重置') {
                return;
              }
            }
            await git.resetBranch(msg.hash, modeChoice.mode);
            vscode.window.showInformationMessage(`已 (${modeChoice.mode}) 重置当前分支到 ${msg.shortHash}`);
            await this.refresh();
            this.callbacks.onAfterGitChange();
            break;
          }
          case 'revertCommit': {
            const confirm = await vscode.window.showWarningMessage(
              `确定要还原提交 '${msg.shortHash}' (${msg.subject}) 吗？（将生成一条新的反向提交）`,
              { modal: true },
              '确认还原'
            );
            if (confirm === '确认还原') {
              try {
                await git.revertCommit(msg.hash);
                vscode.window.showInformationMessage(`已还原提交: ${msg.shortHash}`);
              } catch (e: unknown) {
                const errMsg = e instanceof Error ? e.message : String(e);
                vscode.window.showWarningMessage(`还原提交产生冲突，请在「提交」页签用三方合并解决: ${errMsg}`);
              }
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'createBranchFromCommit': {
            const name = await vscode.window.showInputBox({
              prompt: `从提交 ${msg.shortHash} 新建分支`,
              placeHolder: '例如: feature/from-history'
            });
            if (name && name.trim()) {
              await git.createBranch(name.trim(), msg.hash);
              vscode.window.showInformationMessage(`已从 ${msg.shortHash} 创建并切换到分支 ${name.trim()}`);
              await this.refresh();
              this.callbacks.onAfterGitChange();
            }
            break;
          }
          case 'createTag': {
            const tagName = await vscode.window.showInputBox({
              prompt: `在提交 ${msg.shortHash} 创建标签 (Tag)`,
              placeHolder: '例如: v1.0.0'
            });
            if (tagName && tagName.trim()) {
              await git.createTag(tagName.trim(), msg.hash);
              vscode.window.showInformationMessage(`已创建标签 ${tagName.trim()} → ${msg.shortHash}`);
              await this.refresh();
            }
            break;
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Git-JetStyle 历史: ${message}`);
      }
    });
  }

  async refresh(): Promise<void> {
    const targets = [this.view?.webview, this.editorPanel?.webview].filter(Boolean) as vscode.Webview[];
    if (targets.length === 0) {
      return;
    }

    const git = this.getGitService();
    if (!git || !(await git.isGitRepo())) {
      for (const w of targets) {
        w.postMessage({ type: 'state', isRepo: false, commits: [], branches: [], currentBranch: '' });
      }
      return;
    }

    const [currentBranch, branches, commits] = await Promise.all([
      git.getCurrentBranch(),
      git.getBranches(),
      git.getCommitLog({
        branch: this.currentBranchFilter,
        query: this.currentQuery,
        limit: this.currentLimit,
        filePath: this.currentFilePath || undefined
      })
    ]);

    for (const w of targets) {
      w.postMessage({
        type: 'state',
        isRepo: true,
        currentBranch,
        branches,
        commits,
        branchFilter: this.currentBranchFilter,
        query: this.currentQuery,
        filePath: this.currentFilePath
      });
    }
  }

  private getHtml(isEditorTab: boolean): string {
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
    font-size: var(--vscode-font-size, 12.5px);
    color: var(--vscode-foreground);
    background: var(--vscode-panel-background, var(--vscode-editor-background));
    overflow: hidden;
  }
  .layout {
    display: grid;
    grid-template-columns: 185px minmax(0, 1fr) 275px;
    height: 100vh;
    overflow: hidden;
  }
  .col {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }
  .col-left {
    border-right: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    background: var(--vscode-sideBar-background, transparent);
  }
  .col-right {
    border-left: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    background: var(--vscode-sideBar-background, transparent);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    flex-shrink: 0;
  }
  .search-input {
    flex: 1;
    min-width: 80px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
    border-radius: 4px;
    padding: 3px 7px;
    font-size: 12px;
    outline: none;
  }
  .search-input:focus { border-color: var(--vscode-focusBorder, #3574f0); }
  .btn {
    background: transparent;
    color: var(--vscode-foreground);
    border: 1px solid transparent;
    border-radius: 4px;
    padding: 3px 7px;
    font-size: 11.5px;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18)); }
  .scroll {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
  }
  .sec-title {
    font-size: 10.5px;
    font-weight: 600;
    opacity: 0.6;
    padding: 7px 10px 3px;
    text-transform: uppercase;
  }
  .branch-item {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 10px;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    user-select: none;
  }
  .branch-item:hover { background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.14)); }
  .branch-item.active {
    background: var(--vscode-list-activeSelectionBackground, #3574f0);
    color: var(--vscode-list-activeSelectionForeground, #fff);
  }
  .commit-row {
    display: flex;
    align-items: center;
    height: 24px;
    padding: 0 8px 0 4px;
    gap: 6px;
    cursor: pointer;
    user-select: none;
  }
  .commit-row:hover { background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12)); }
  .commit-row.selected {
    background: var(--vscode-list-activeSelectionBackground, #3574f0);
    color: var(--vscode-list-activeSelectionForeground, #fff);
  }
  .graph-cell {
    flex-shrink: 0;
    height: 24px;
    display: flex;
    align-items: center;
  }
  .graph-cell svg {
    display: block;
    overflow: visible;
  }
  .ref-pill {
    font-size: 10.5px;
    padding: 0 5px;
    border-radius: 3px;
    line-height: 16px;
    font-weight: 600;
    flex-shrink: 0;
    background: rgba(53, 116, 240, 0.18);
    color: var(--vscode-textLink-foreground, #1a66d1);
    border: 1px solid rgba(53, 116, 240, 0.35);
  }
  .ref-pill.head-pill {
    background: rgba(212, 160, 23, 0.22);
    color: #b58900;
    border-color: rgba(212, 160, 23, 0.5);
  }
  .commit-row.selected .ref-pill {
    background: rgba(255,255,255,0.22);
    color: #fff;
    border-color: rgba(255,255,255,0.45);
  }
  .subject {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .author {
    width: 82px;
    text-align: right;
    font-size: 11.5px;
    opacity: 0.72;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .date {
    width: 108px;
    text-align: right;
    font-size: 11px;
    opacity: 0.65;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .right-files {
    flex: 1.3;
    overflow-y: auto;
    padding: 4px 0;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
  }
  .right-meta {
    flex: 0.9;
    overflow-y: auto;
    padding: 8px 10px;
    font-size: 12px;
    line-height: 1.5;
  }
  .meta-hash {
    font-family: var(--vscode-editor-font-family, monospace);
    color: var(--vscode-textLink-foreground, #1a66d1);
    font-weight: 600;
  }
  .meta-msg {
    margin-top: 6px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .file-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    cursor: pointer;
    user-select: none;
  }
  .file-row:hover { background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.14)); }
  .st-M { color: #2b7de9; }
  .st-A { color: #2e8b57; }
  .st-D { color: #8c8c8c; text-decoration: line-through; }
  .st-R { color: #b58900; }
  .badge { font-weight: 700; width: 14px; text-align: center; flex-shrink: 0; font-size: 11px; }
  .empty { padding: 20px 10px; text-align: center; opacity: 0.6; font-size: 12px; }
  .load-more {
    text-align: center;
    padding: 8px;
  }
  /* Floating Right-Click Context Menu */
  .ctx-menu {
    display: none;
    position: fixed;
    min-width: 190px;
    padding: 4px;
    border-radius: 6px;
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
    color: var(--vscode-menu-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-menu-border, rgba(128,128,128,0.35));
    box-shadow: 0 6px 18px rgba(0,0,0,0.24);
    z-index: 999;
  }
  .ctx-menu.open { display: block; }
  .ctx-item {
    padding: 5px 10px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  .ctx-item:hover {
    background: var(--vscode-menu-selectionBackground, #3574f0);
    color: var(--vscode-menu-selectionForeground, #fff);
  }
  .ctx-div {
    height: 1px;
    margin: 4px 2px;
    background: var(--vscode-menu-separatorBackground, rgba(128,128,128,0.22));
  }
  .file-filter-pill {
    display: none;
    align-items: center;
    gap: 5px;
    max-width: 240px;
    padding: 2px 7px;
    border-radius: 10px;
    background: rgba(53, 116, 240, 0.14);
    color: var(--vscode-foreground);
    font-size: 11.5px;
    flex-shrink: 0;
  }
  .file-filter-pill.show { display: inline-flex; }
  .file-filter-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-filter-close {
    cursor: pointer;
    opacity: 0.75;
    font-weight: 700;
  }
  .file-filter-close:hover { opacity: 1; }
</style>
</head>
<body>
<div class="layout">
  <!-- Left: Branch Filter -->
  <div class="col col-left">
    <div class="bar">
      <input class="search-input" id="branchSearch" placeholder="筛选分支..." />
    </div>
    <div class="scroll" id="branchCol"></div>
  </div>

  <!-- Center: Commit Graph + Log -->
  <div class="col">
    <div class="bar">
      <span class="file-filter-pill" id="fileFilterPill"><span class="file-filter-text" id="fileFilterText"></span><span class="file-filter-close" id="fileFilterClose" title="清除路径筛选">×</span></span>
      <input class="search-input" id="logSearch" placeholder="搜索提交消息、哈希或作者 (回车)..." />
      <button class="btn" id="btnRefresh" title="刷新提交历史">↻ 刷新</button>
      ${isEditorTab ? '' : '<button class="btn" id="btnPopout" title="在主编辑区放大查看">↗ 放大</button>'}
    </div>
    <div class="scroll" id="logCol">
      <div class="empty">正在加载提交历史...</div>
    </div>
  </div>

  <!-- Right: Changed Files + Commit Details -->
  <div class="col col-right">
    <div class="bar"><span id="filesHeader" style="font-weight:600;font-size:12px;">提交改动文件</span></div>
    <div class="right-files" id="filesCol"><div class="empty">点击一条提交查看改动文件</div></div>
    <div class="right-meta" id="metaCol"><div class="empty">提交详情</div></div>
  </div>
</div>

<div class="ctx-menu" id="ctxMenu"></div>

<script>
  const vscode = acquireVsCodeApi();
  let branches = [];
  let commits = [];
  let currentBranch = '';
  let branchFilter = '__ALL__';
  let selectedHash = null;
  let currentDetails = null;

  const branchSearch = document.getElementById('branchSearch');
  const branchCol = document.getElementById('branchCol');
  const logSearch = document.getElementById('logSearch');
  const logCol = document.getElementById('logCol');
  const filesHeader = document.getElementById('filesHeader');
  const filesCol = document.getElementById('filesCol');
  const metaCol = document.getElementById('metaCol');
  const ctxMenu = document.getElementById('ctxMenu');

  const fileFilterPill = document.getElementById('fileFilterPill');
  const fileFilterText = document.getElementById('fileFilterText');
  const fileFilterClose = document.getElementById('fileFilterClose');
  fileFilterClose.addEventListener('click', () => vscode.postMessage({ type: 'clearFileFilter' }));

  document.getElementById('btnRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  const btnPopout = document.getElementById('btnPopout');
  if (btnPopout) {
    btnPopout.addEventListener('click', () => vscode.postMessage({ type: 'openInEditor' }));
  }

  branchSearch.addEventListener('input', renderBranches);
  logSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      vscode.postMessage({ type: 'filter', branch: branchFilter, query: logSearch.value.trim() });
    }
  });
  document.addEventListener('click', () => ctxMenu.classList.remove('open'));

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'state') {
      if (!msg.isRepo) {
        logCol.innerHTML = '<div class="empty">当前工作区不是 Git 仓库</div>';
        return;
      }
      branches = msg.branches || [];
      commits = msg.commits || [];
      currentBranch = msg.currentBranch || '';
      branchFilter = msg.branchFilter || '__ALL__';
      const fp = msg.filePath || '';
      if (fp) {
        fileFilterText.textContent = '📄 ' + fp;
        fileFilterPill.title = '路径历史筛选: ' + fp;
        fileFilterPill.classList.add('show');
      } else {
        fileFilterPill.classList.remove('show');
      }
      renderBranches();
      renderCommits();
      if (commits.length > 0) {
        const keep = commits.find(c => c.hash === selectedHash);
        selectCommit(keep ? keep.hash : commits[0].hash);
      } else {
        filesCol.innerHTML = '<div class="empty">没有匹配的提交</div>';
        metaCol.innerHTML = '';
      }
    } else if (msg.type === 'commitDetails') {
      if (msg.hash !== selectedHash) return;
      currentDetails = msg;
      renderDetails();
    }
  });

  function setBranchFilter(ref) {
    branchFilter = ref;
    vscode.postMessage({ type: 'filter', branch: ref, query: logSearch.value.trim() });
  }

  function renderBranches() {
    branchCol.innerHTML = '';
    const q = branchSearch.value.trim().toLowerCase();

    const addItem = (label, refValue, icon) => {
      const div = document.createElement('div');
      div.className = 'branch-item' + (branchFilter === refValue ? ' active' : '');
      div.title = label;
      div.textContent = (icon ? icon + ' ' : '') + label;
      div.addEventListener('click', () => setBranchFilter(refValue));
      branchCol.appendChild(div);
    };

    if (!q) {
      addItem('全部提交 (All)', '__ALL__', '🌐');
      addItem('HEAD (' + (currentBranch || '当前') + ')', 'HEAD', '●');
    }

    const local = branches.filter(b => !b.isRemote && (!q || b.name.toLowerCase().includes(q)));
    const remote = branches.filter(b => b.isRemote && (!q || b.name.toLowerCase().includes(q)));

    if (local.length > 0) {
      const t = document.createElement('div');
      t.className = 'sec-title';
      t.textContent = '本地 (' + local.length + ')';
      branchCol.appendChild(t);
      for (const b of local) addItem(b.name, b.name, b.isCurrent ? '★' : '⎇');
    }
    if (remote.length > 0) {
      const t = document.createElement('div');
      t.className = 'sec-title';
      t.textContent = '远程 (' + remote.length + ')';
      branchCol.appendChild(t);
      for (const b of remote) addItem(b.name, b.name, '☁');
    }
  }

  // Proper Git DAG lane & Bézier curve layout (continuous rails + fork/merge curves)
  const LANE_COLORS = ['#3574f0', '#2ea043', '#d29922', '#a371f7', '#e5534b', '#00a8b5', '#db61a2'];
  const LANE_STEP = 14;
  const ROW_H = 24;
  const MID_Y = 12;

  function laneX(col) {
    return 10 + col * LANE_STEP;
  }

  function computeGraphRows(list) {
    // lanes[i] = { hash, colorIdx } | null
    const lanes = [];
    let nextColor = 0;

    const allocLane = (hash, preferredColor) => {
      const freeIdx = lanes.indexOf(null);
      const colorIdx = typeof preferredColor === 'number' ? preferredColor : (nextColor++ % LANE_COLORS.length);
      const slot = { hash, colorIdx };
      if (freeIdx !== -1) {
        lanes[freeIdx] = slot;
        return freeIdx;
      }
      lanes.push(slot);
      return lanes.length - 1;
    };

    const trimLanes = () => {
      while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
        lanes.pop();
      }
    };

    let globalMaxCols = 1;
    const rows = list.map((c) => {
      const before = lanes.map((s) => (s ? { ...s } : null));
      const matchingCols = [];
      for (let i = 0; i < before.length; i++) {
        if (before[i] && before[i].hash === c.hash) {
          matchingCols.push(i);
        }
      }

      let col;
      let nodeColorIdx;
      let hasTopIncoming = false;

      if (matchingCols.length > 0) {
        col = matchingCols[0];
        nodeColorIdx = before[col].colorIdx;
        hasTopIncoming = true;
      } else {
        col = allocLane(c.hash);
        nodeColorIdx = lanes[col].colorIdx;
        hasTopIncoming = false;
      }

      const paths = [];

      // 1. Incoming top lines & pass-through rails
      for (let i = 0; i < before.length; i++) {
        const slot = before[i];
        if (!slot) continue;
        const color = LANE_COLORS[slot.colorIdx % LANE_COLORS.length];
        if (slot.hash === c.hash) {
          if (i === col) {
            paths.push({ d: 'M ' + laneX(col) + ' 0 L ' + laneX(col) + ' ' + MID_Y, color });
          } else {
            // Converging branch into this commit
            const x1 = laneX(i);
            const x2 = laneX(col);
            paths.push({
              d: 'M ' + x1 + ' 0 C ' + x1 + ' ' + (MID_Y * 0.7) + ', ' + x2 + ' ' + (MID_Y * 0.3) + ', ' + x2 + ' ' + MID_Y,
              color
            });
            lanes[i] = null;
          }
        } else {
          // Continuous pass-through rail from top to bottom
          paths.push({ d: 'M ' + laneX(i) + ' 0 L ' + laneX(i) + ' ' + ROW_H, color });
        }
      }

      // 2. Outgoing bottom lines to parents
      const parents = c.parents || [];
      if (parents.length === 0) {
        lanes[col] = null;
      } else {
        // Primary parent stays on col (or merges into an existing lane if already tracked)
        const p0 = parents[0];
        const existingP0 = lanes.findIndex((s, idx) => idx !== col && s && s.hash === p0);
        if (existingP0 !== -1) {
          const x1 = laneX(col);
          const x2 = laneX(existingP0);
          paths.push({
            d: 'M ' + x1 + ' ' + MID_Y + ' C ' + x1 + ' ' + (MID_Y + 8) + ', ' + x2 + ' ' + (MID_Y + 4) + ', ' + x2 + ' ' + ROW_H,
            color: LANE_COLORS[nodeColorIdx % LANE_COLORS.length]
          });
          lanes[col] = null;
        } else {
          lanes[col] = { hash: p0, colorIdx: nodeColorIdx };
          paths.push({
            d: 'M ' + laneX(col) + ' ' + MID_Y + ' L ' + laneX(col) + ' ' + ROW_H,
            color: LANE_COLORS[nodeColorIdx % LANE_COLORS.length]
          });
        }

        // Secondary merge parents branch out with smooth Bézier curves
        for (let k = 1; k < parents.length; k++) {
          const pk = parents[k];
          let targetCol = lanes.findIndex((s) => s && s.hash === pk);
          let curveColorIdx;
          if (targetCol !== -1) {
            curveColorIdx = lanes[targetCol].colorIdx;
          } else {
            targetCol = allocLane(pk);
            curveColorIdx = lanes[targetCol].colorIdx;
          }
          const x1 = laneX(col);
          const x2 = laneX(targetCol);
          paths.push({
            d: 'M ' + x1 + ' ' + MID_Y + ' C ' + x1 + ' ' + (MID_Y + 8) + ', ' + x2 + ' ' + (MID_Y + 4) + ', ' + x2 + ' ' + ROW_H,
            color: LANE_COLORS[curveColorIdx % LANE_COLORS.length]
          });
        }
      }

      trimLanes();
      const rowCols = Math.max(before.length, lanes.length, col + 1);
      if (rowCols > globalMaxCols) globalMaxCols = rowCols;

      return {
        col,
        color: LANE_COLORS[nodeColorIdx % LANE_COLORS.length],
        isMerge: parents.length > 1,
        hasTopIncoming,
        paths
      };
    });

    return { rows, maxCols: globalMaxCols };
  }

  function renderCommits() {
    logCol.innerHTML = '';
    if (commits.length === 0) {
      logCol.innerHTML = '<div class="empty">没有找到提交记录</div>';
      return;
    }

    const { rows, maxCols } = computeGraphRows(commits);
    const svgW = Math.min(148, Math.max(28, maxCols * LANE_STEP + 10));

    commits.forEach((c, idx) => {
      const g = rows[idx];
      const row = document.createElement('div');
      row.className = 'commit-row' + (c.hash === selectedHash ? ' selected' : '');

      const cx = laneX(g.col);
      const pathMarkup = g.paths
        .map((p) => '<path d="' + p.d + '" fill="none" stroke="' + p.color + '" stroke-width="1.9" stroke-linecap="round"/>')
        .join('');
      const nodeMarkup = g.isMerge
        ? '<circle cx="' + cx + '" cy="' + MID_Y + '" r="4.2" fill="var(--vscode-panel-background, #fff)" stroke="' + g.color + '" stroke-width="2"/>'
        : '<circle cx="' + cx + '" cy="' + MID_Y + '" r="3.6" fill="' + g.color + '" stroke="var(--vscode-panel-background, #fff)" stroke-width="1.2"/>';

      const svg = '<svg width="' + svgW + '" height="' + ROW_H + '" viewBox="0 0 ' + svgW + ' ' + ROW_H + '">'
        + pathMarkup + nodeMarkup + '</svg>';

      const graphCell = document.createElement('span');
      graphCell.className = 'graph-cell';
      graphCell.innerHTML = svg;
      row.appendChild(graphCell);

      for (const r of (c.refs || []).slice(0, 3)) {
        const pill = document.createElement('span');
        pill.className = 'ref-pill' + (r.includes('HEAD') ? ' head-pill' : '');
        pill.textContent = r.replace('HEAD -> ', '● ');
        row.appendChild(pill);
      }

      const subj = document.createElement('span');
      subj.className = 'subject';
      subj.title = c.subject;
      subj.textContent = c.subject;

      const author = document.createElement('span');
      author.className = 'author';
      author.title = c.author;
      author.textContent = c.author;

      const date = document.createElement('span');
      date.className = 'date';
      date.textContent = c.date;

      row.appendChild(subj);
      row.appendChild(author);
      row.appendChild(date);

      row.addEventListener('click', () => selectCommit(c.hash));
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        selectCommit(c.hash);
        openContextMenu(e.clientX, e.clientY, c);
      });

      logCol.appendChild(row);
    });

    const moreDiv = document.createElement('div');
    moreDiv.className = 'load-more';
    const moreBtn = document.createElement('button');
    moreBtn.className = 'btn';
    moreBtn.textContent = '加载更多历史提交...';
    moreBtn.addEventListener('click', () => vscode.postMessage({ type: 'loadMore' }));
    moreDiv.appendChild(moreBtn);
    logCol.appendChild(moreDiv);
  }

  function selectCommit(hash) {
    selectedHash = hash;
    const rows = logCol.querySelectorAll('.commit-row');
    commits.forEach((c, i) => {
      if (rows[i]) rows[i].classList.toggle('selected', c.hash === hash);
    });
    filesCol.innerHTML = '<div class="empty">正在加载改动文件...</div>';
    vscode.postMessage({ type: 'selectCommit', hash });
  }

  function renderDetails() {
    if (!currentDetails) return;
    const commit = commits.find(c => c.hash === selectedHash);
    const files = currentDetails.files || [];
    filesHeader.textContent = '改动文件 (' + files.length + ')';
    filesCol.innerHTML = '';

    if (files.length === 0) {
      filesCol.innerHTML = '<div class="empty">此提交没有文件改动</div>';
    } else {
      files.forEach((f, idx) => {
        const name = f.path.split('/').pop();
        const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
        const row = document.createElement('div');
        row.className = 'file-row';
        row.title = f.path;
        row.innerHTML =
          '<span class="badge st-' + esc(f.status) + '">' + esc(f.status) + '</span>'
          + '<span class="subject"><span class="st-' + esc(f.status) + '">' + esc(name) + '</span>'
          + (dir ? ' <span style="opacity:.55;font-size:11px;">' + esc(dir) + '</span>' : '') + '</span>';
        row.addEventListener('click', () => {
          vscode.postMessage({
            type: 'openCommitFile',
            commitHash: selectedHash,
            parentHash: currentDetails.parentHash,
            files,
            index: idx
          });
        });
        filesCol.appendChild(row);
      });
    }

    if (commit) {
      metaCol.innerHTML =
        '<div><span class="meta-hash">' + esc(commit.shortHash) + '</span> · ' + esc(commit.author) + ' &lt;' + esc(commit.email) + '&gt;</div>'
        + '<div style="opacity:.65;font-size:11px;">' + esc(commit.date) + '</div>'
        + '<div class="meta-msg">' + esc(currentDetails.body || commit.subject) + '</div>';
    }
  }

  function openContextMenu(x, y, commit) {
    ctxMenu.innerHTML = '';
    const add = (label, fn) => {
      const el = document.createElement('div');
      el.className = 'ctx-item';
      el.textContent = label;
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        ctxMenu.classList.remove('open');
        fn();
      });
      ctxMenu.appendChild(el);
    };
    const div = () => {
      const el = document.createElement('div');
      el.className = 'ctx-div';
      ctxMenu.appendChild(el);
    };

    add('复制修订号 (' + commit.shortHash + ')', () => vscode.postMessage({ type: 'copyHash', hash: commit.hash }));
    add('拣选 (Cherry-pick)', () => vscode.postMessage({ type: 'cherryPick', hash: commit.hash, shortHash: commit.shortHash }));
    div();
    add('签出修订...', () => vscode.postMessage({ type: 'checkoutCommit', hash: commit.hash, shortHash: commit.shortHash }));
    add('与本地工作树比较', () => vscode.postMessage({ type: 'compareWorkingTree', hash: commit.hash }));
    div();
    add('将当前分支重置到此处...', () => vscode.postMessage({ type: 'resetBranch', hash: commit.hash, shortHash: commit.shortHash, subject: commit.subject }));
    add('还原提交 (Revert)...', () => vscode.postMessage({ type: 'revertCommit', hash: commit.hash, shortHash: commit.shortHash, subject: commit.subject }));
    div();
    add('从此提交新建分支...', () => vscode.postMessage({ type: 'createBranchFromCommit', hash: commit.hash, shortHash: commit.shortHash }));
    add('新建标签 (Tag)...', () => vscode.postMessage({ type: 'createTag', hash: commit.hash, shortHash: commit.shortHash }));

    ctxMenu.classList.add('open');
    const maxX = window.innerWidth - 205;
    const maxY = window.innerHeight - 260;
    ctxMenu.style.left = Math.max(4, Math.min(x, maxX)) + 'px';
    ctxMenu.style.top = Math.max(4, Math.min(y, maxY)) + 'px';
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
