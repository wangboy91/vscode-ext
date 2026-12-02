import * as vscode from 'vscode';
import { BranchCompareResult, GitService } from '../git/gitService';

export class ComparePanel {
  private static currentPanel: ComparePanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private targetBranch = '';

  private constructor(
    private readonly getGitService: () => GitService | undefined,
    private readonly onOpenDiffFile: (targetBranch: string, filePath: string) => void,
    private readonly onAfterGitChange: () => void
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'gitJetStyle.comparePanel',
      'Git-JetStyle: 分支比较',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    this.panel.webview.html = this.getHtml();
    this.panel.onDidDispose(() => {
      ComparePanel.currentPanel = undefined;
    });

    this.panel.webview.onDidReceiveMessage(async (msg) => {
      const git = this.getGitService();
      if (!git) {
        return;
      }

      try {
        if (msg.type === 'ready' || msg.type === 'refresh') {
          await this.load();
        } else if (msg.type === 'openFileDiff') {
          this.onOpenDiffFile(this.targetBranch, msg.path);
        } else if (msg.type === 'openAllDiff') {
          this.onOpenDiffFile(this.targetBranch, '');
        } else if (msg.type === 'cherryPick') {
          try {
            await git.cherryPick(msg.hash);
            vscode.window.showInformationMessage(`Cherry-pick 成功: ${msg.hash}`);
          } catch (e: unknown) {
            const errMsg = e instanceof Error ? e.message : String(e);
            vscode.window.showWarningMessage(`Cherry-pick 出现冲突，请用三方合并器解决: ${errMsg}`);
          }
          this.onAfterGitChange();
          await this.load();
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Git-JetStyle 分支比较: ${message}`);
      }
    });
  }

  static async show(
    targetBranch: string,
    getGitService: () => GitService | undefined,
    onOpenDiffFile: (targetBranch: string, filePath: string) => void,
    onAfterGitChange: () => void
  ): Promise<void> {
    if (!ComparePanel.currentPanel) {
      ComparePanel.currentPanel = new ComparePanel(getGitService, onOpenDiffFile, onAfterGitChange);
    } else {
      ComparePanel.currentPanel.panel.reveal(vscode.ViewColumn.Active);
    }
    ComparePanel.currentPanel.targetBranch = targetBranch;
    await ComparePanel.currentPanel.load();
  }

  private async load(): Promise<void> {
    const git = this.getGitService();
    if (!git) {
      return;
    }
    const currentBranch = await git.getCurrentBranch();
    const result: BranchCompareResult = await git.compareBranches(currentBranch, this.targetBranch);
    this.panel.title = `比较: ${this.targetBranch} ↔ ${currentBranch}`;
    this.panel.webview.postMessage({ type: 'data', result });
  }

  private getHtml(): string {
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
    background: var(--vscode-editor-background);
  }
  .page { display: flex; flex-direction: column; height: 100vh; }
  .topbar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 14px;
    background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
  }
  .title { font-weight: 600; font-size: 13px; }
  .spacer { flex: 1; }
  .btn {
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.18));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
    border-radius: 4px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.3)); }
  .btn-primary {
    background: var(--vscode-button-background, #3574f0);
    color: var(--vscode-button-foreground, #fff);
    border-color: transparent;
  }
  .btn-primary:hover { background: var(--vscode-button-hoverBackground, #2b65d9); }
  .tabs {
    display: flex;
    gap: 4px;
    padding: 6px 14px 0;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
  }
  .tab {
    padding: 6px 12px;
    cursor: pointer;
    border-bottom: 2px solid transparent;
    font-size: 12.5px;
    opacity: 0.75;
  }
  .tab.active {
    opacity: 1;
    font-weight: 600;
    border-bottom-color: var(--vscode-focusBorder, #3574f0);
  }
  .content { flex: 1; overflow-y: auto; padding: 12px 14px; }
  .section { margin-bottom: 18px; }
  .section-h {
    font-weight: 600;
    font-size: 12.5px;
    margin-bottom: 8px;
    padding: 5px 8px;
    border-radius: 4px;
    background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.12));
  }
  .commit-row, .file-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border-bottom: 1px solid rgba(128,128,128,0.12);
    border-radius: 3px;
  }
  .file-row { cursor: pointer; }
  .commit-row:hover, .file-row:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
  }
  .hash {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 12px;
    color: var(--vscode-textLink-foreground, #3574f0);
    flex-shrink: 0;
  }
  .subj { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { font-size: 11.5px; opacity: 0.65; flex-shrink: 0; }
  .badge {
    font-weight: 700;
    width: 18px;
    text-align: center;
    flex-shrink: 0;
  }
  .st-M { color: #2b7de9; }
  .st-A { color: #2e8b57; }
  .st-D { color: #8c8c8c; }
  .st-R { color: #b58900; }
  .empty { opacity: 0.6; padding: 10px 8px; font-size: 12px; }
</style>
</head>
<body>
<div class="page">
  <div class="topbar">
    <span class="title" id="titleText">正在比较分支...</span>
    <span class="spacer"></span>
    <button class="btn btn-primary" id="btnDiffWorking">显示与工作树的差异 (支持 << 合入)</button>
    <button class="btn" id="btnRefresh">↻ 刷新</button>
  </div>
  <div class="tabs">
    <div class="tab active" id="tabCommits">提交记录对比</div>
    <div class="tab" id="tabFiles">差异文件</div>
  </div>
  <div class="content" id="content"></div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  let data = null;
  let activeTab = 'commits';

  const titleText = document.getElementById('titleText');
  const tabCommits = document.getElementById('tabCommits');
  const tabFiles = document.getElementById('tabFiles');
  const content = document.getElementById('content');

  document.getElementById('btnRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  document.getElementById('btnDiffWorking').addEventListener('click', () => vscode.postMessage({ type: 'openAllDiff' }));

  tabCommits.addEventListener('click', () => { activeTab = 'commits'; render(); });
  tabFiles.addEventListener('click', () => { activeTab = 'files'; render(); });

  window.addEventListener('message', (event) => {
    if (event.data.type === 'data') {
      data = event.data.result;
      render();
    }
  });

  function render() {
    if (!data) return;
    titleText.textContent = data.targetBranch + '  ↔  ' + data.currentBranch + ' (当前)';
    tabCommits.textContent = '提交记录对比 (' + data.onlyInTarget.length + ' / ' + data.onlyInCurrent.length + ')';
    tabFiles.textContent = '差异文件 (' + data.diffFiles.length + ')';
    tabCommits.classList.toggle('active', activeTab === 'commits');
    tabFiles.classList.toggle('active', activeTab === 'files');
    content.innerHTML = '';

    if (activeTab === 'commits') {
      const sec1 = document.createElement('div');
      sec1.className = 'section';
      sec1.innerHTML = '<div class="section-h">仅在 ' + esc(data.targetBranch) + ' 中存在、但不在 ' + esc(data.currentBranch) + ' 中的提交 (' + data.onlyInTarget.length + ')</div>';
      if (data.onlyInTarget.length === 0) {
        sec1.innerHTML += '<div class="empty">没有待合入的提交</div>';
      } else {
        for (const c of data.onlyInTarget) {
          const row = document.createElement('div');
          row.className = 'commit-row';
          row.innerHTML = '<span class="hash">' + esc(c.hash) + '</span>'
            + '<span class="subj" title="' + esc(c.subject) + '">' + esc(c.subject) + '</span>'
            + '<span class="meta">' + esc(c.author) + ' · ' + esc(c.date) + '</span>';
          const cp = document.createElement('button');
          cp.className = 'btn';
          cp.textContent = 'Cherry-Pick';
          cp.addEventListener('click', () => vscode.postMessage({ type: 'cherryPick', hash: c.hash }));
          row.appendChild(cp);
          sec1.appendChild(row);
        }
      }
      content.appendChild(sec1);

      const sec2 = document.createElement('div');
      sec2.className = 'section';
      sec2.innerHTML = '<div class="section-h">仅在 ' + esc(data.currentBranch) + ' 中存在、但不在 ' + esc(data.targetBranch) + ' 中的提交 (' + data.onlyInCurrent.length + ')</div>';
      if (data.onlyInCurrent.length === 0) {
        sec2.innerHTML += '<div class="empty">没有领先的提交</div>';
      } else {
        for (const c of data.onlyInCurrent) {
          const row = document.createElement('div');
          row.className = 'commit-row';
          row.innerHTML = '<span class="hash">' + esc(c.hash) + '</span>'
            + '<span class="subj" title="' + esc(c.subject) + '">' + esc(c.subject) + '</span>'
            + '<span class="meta">' + esc(c.author) + ' · ' + esc(c.date) + '</span>';
          sec2.appendChild(row);
        }
      }
      content.appendChild(sec2);
    } else {
      if (data.diffFiles.length === 0) {
        content.innerHTML = '<div class="empty">两个分支之间没有文件差异</div>';
        return;
      }
      for (const f of data.diffFiles) {
        const row = document.createElement('div');
        row.className = 'file-row';
        row.innerHTML = '<span class="badge st-' + esc(f.status) + '">' + esc(f.status) + '</span>'
          + '<span class="subj">' + esc(f.path) + '</span>'
          + '<span class="meta">点击查看并排 Diff</span>';
        row.addEventListener('click', () => vscode.postMessage({ type: 'openFileDiff', path: f.path }));
        content.appendChild(row);
      }
    }
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
