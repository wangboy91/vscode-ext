import * as vscode from 'vscode';
import { computeThreeWayRegions, ThreeWayRegion } from '../git/diffUtils';
import { GitService } from '../git/gitService';

export class MergePanel {
  private static panels = new Map<string, MergePanel>();
  private readonly panel: vscode.WebviewPanel;
  private isDisposed = false;

  private constructor(
    private readonly filePath: string,
    private readonly getGitService: () => GitService | undefined,
    private readonly onResolved: () => void
  ) {
    const fileName = filePath.split('/').pop() || filePath;
    this.panel = vscode.window.createWebviewPanel(
      'gitJetStyle.mergePanel',
      `三方合并: ${fileName}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    this.panel.onDidDispose(() => {
      this.isDisposed = true;
      MergePanel.panels.delete(this.filePath);
    });

    this.panel.webview.onDidReceiveMessage(async (msg) => {
      const git = this.getGitService();
      if (!git) {
        this.panel.webview.postMessage({ type: 'error', message: '未找到 Git 仓库实例' });
        return;
      }

      try {
        if (msg.type === 'ready' || msg.type === 'reload') {
          await this.loadContent();
        } else if (msg.type === 'deleteFile') {
          const confirm = await vscode.window.showWarningMessage(
            `确定要删除文件 '${this.filePath}' 并标记此合并冲突已解决吗？（将执行 git rm）`,
            { modal: true },
            '确认删除文件'
          );
          if (confirm !== '确认删除文件') {
            return;
          }
          await git.resolveConflictByDelete(this.filePath);
          this.onResolved();
          this.panel.dispose();
          await this.promptNextConflictIfAny(git, `已删除文件并解决冲突: ${this.filePath}`);
        } else if (msg.type === 'saveResolved') {
          const content: string = msg.content ?? '';
          const unresolvedCount: number = msg.unresolvedCount ?? 0;
          const isDeleteConflict: boolean = !!msg.isDeleteConflict;

          // Guard against accidentally saving a 0-byte empty file on delete/modify conflicts
          if (isDeleteConflict && content.length === 0) {
            const choice = await vscode.window.showWarningMessage(
              `检测到删除/修改冲突且最终结果为空，请明确选择操作：`,
              { modal: true },
              '删除文件 (git rm)',
              '保存为空文件 (git add)'
            );
            if (choice === '删除文件 (git rm)') {
              await git.resolveConflictByDelete(this.filePath);
              this.onResolved();
              this.panel.dispose();
              await this.promptNextConflictIfAny(git, `已删除文件并解决冲突: ${this.filePath}`);
              return;
            }
            if (choice !== '保存为空文件 (git add)') {
              return;
            }
          } else if (unresolvedCount > 0) {
            const confirm = await vscode.window.showWarningMessage(
              `还有 ${unresolvedCount} 处冲突未明确选择，确定直接按当前中间结果保存并标记已解决吗？`,
              { modal: true },
              '强制保存并解决'
            );
            if (confirm !== '强制保存并解决') {
              return;
            }
          }

          await git.resolveConflictAndStage(this.filePath, content);
          this.onResolved();
          this.panel.dispose();
          await this.promptNextConflictIfAny(git, `已保存并解决冲突: ${this.filePath}`);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Git-JetStyle 三方合并: ${message}`);
        this.panel.webview.postMessage({ type: 'error', message });
      }
    });

    // Set HTML strictly AFTER message listener is attached to avoid missing 'ready'
    this.panel.webview.html = this.getHtml();
  }

  static async open(
    filePath: string,
    getGitService: () => GitService | undefined,
    onResolved: () => void
  ): Promise<void> {
    const normalized = filePath.replace(/\\/g, '/');
    const existing = MergePanel.panels.get(normalized);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      await existing.loadContent();
      return;
    }

    const instance = new MergePanel(normalized, getGitService, onResolved);
    MergePanel.panels.set(normalized, instance);
  }

  private async promptNextConflictIfAny(git: GitService, doneMessage: string): Promise<void> {
    try {
      const status = await git.getStatus();
      const remaining = status.filter((f) => f.status === 'conflicted');
      if (remaining.length === 0) {
        vscode.window.showInformationMessage(`${doneMessage}（所有冲突已全部解决！）`);
        return;
      }
      const nextAction = await vscode.window.showInformationMessage(
        `${doneMessage}，还剩 ${remaining.length} 个冲突文件`,
        '继续解决下一个冲突'
      );
      if (nextAction === '继续解决下一个冲突') {
        await MergePanel.open(remaining[0].path, this.getGitService, this.onResolved);
      }
    } catch {
      vscode.window.showInformationMessage(doneMessage);
    }
  }

  private async loadContent(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    const git = this.getGitService();
    if (!git) {
      return;
    }

    const data = await git.getThreeWayContent(this.filePath);
    if (this.isDisposed) {
      return;
    }
    const regions: ThreeWayRegion[] = computeThreeWayRegions(data.ours, data.theirs, data.working);
    const eol = data.working.includes('\r\n') ? '\r\n' : '\n';

    this.panel.webview.postMessage({
      type: 'init',
      filePath: this.filePath,
      oursLabel: data.oursLabel,
      theirsLabel: data.theirsLabel,
      oursDeleted: data.oursDeleted,
      theirsDeleted: data.theirsDeleted,
      conflictType: data.conflictType,
      eol,
      regions
    });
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
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    overflow: hidden;
  }
  .page {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .topbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    background: var(--vscode-titleBar-activeBackground, var(--vscode-sideBar-background));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    flex-shrink: 0;
  }
  .file-title {
    font-weight: 600;
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 280px;
  }
  .badge {
    font-size: 11.5px;
    padding: 2px 8px;
    border-radius: 10px;
    font-weight: 600;
  }
  .badge-warn { background: rgba(241, 76, 76, 0.25); color: #f48771; }
  .badge-ok { background: rgba(46, 160, 67, 0.25); color: #73c991; }
  .btn {
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
    border-radius: 4px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.35)); }
  .btn-save {
    background: #2e7d32;
    color: #fff;
    border: 1px solid #2e7d32;
    font-weight: 600;
  }
  .btn-save:hover { background: #388e3c; }
  .btn-danger {
    background: #c93b3b;
    color: #fff;
    border: 1px solid #c93b3b;
    font-weight: 600;
  }
  .btn-danger:hover { background: #dc4a4a; }
  .delete-banner {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 14px;
    background: rgba(241, 76, 76, 0.12);
    border-bottom: 1px solid rgba(241, 76, 76, 0.35);
    font-size: 12.5px;
    flex-shrink: 0;
  }
  .delete-banner.visible { display: flex; }
  .delete-banner-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .spacer { flex: 1; }
  .col-headers {
    display: grid;
    grid-template-columns: 1fr 48px 1.15fr 48px 1fr;
    background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    font-size: 12px;
    font-weight: 600;
    flex-shrink: 0;
  }
  .col-h {
    padding: 6px 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .col-h.mid {
    text-align: center;
    background: rgba(53, 116, 240, 0.12);
    border-left: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    border-right: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
  }
  .col-h.act {
    text-align: center;
    opacity: 0.6;
    font-weight: 400;
  }
  .merge-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 48px minmax(0, 1.15fr) 48px minmax(0, 1fr);
    overflow: hidden;
    font-family: var(--vscode-editor-font-family, Consolas, 'Courier New', monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    line-height: 20px;
  }
  .pane-scroll {
    overflow: auto;
    height: 100%;
    position: relative;
  }
  .pane-scroll.mid-pane {
    border-left: 1px solid rgba(128,128,128,0.22);
    border-right: 1px solid rgba(128,128,128,0.22);
  }
  .gutter-scroll {
    overflow: hidden;
    height: 100%;
    background: var(--vscode-editorGutter-background, rgba(128,128,128,0.06));
    user-select: none;
  }
  .pane-inner {
    min-width: max-content;
    width: 100%;
  }
  .block {
    padding: 4px 10px 4px 0;
    border-bottom: 1px solid rgba(128,128,128,0.12);
    white-space: pre;
    overflow: visible;
  }
  .block-common {
    opacity: 0.88;
  }
  .block-ours {
    background: rgba(56, 139, 253, 0.13);
    border-top: 1px solid rgba(241, 76, 76, 0.45);
    border-bottom: 1px solid rgba(241, 76, 76, 0.45);
  }
  .block-theirs {
    background: rgba(163, 113, 247, 0.14);
    border-top: 1px solid rgba(241, 76, 76, 0.45);
    border-bottom: 1px solid rgba(241, 76, 76, 0.45);
  }
  .block-result {
    padding: 4px 6px;
    background: rgba(241, 76, 76, 0.10);
    border-top: 1px solid rgba(241, 76, 76, 0.45);
    border-bottom: 1px solid rgba(241, 76, 76, 0.45);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .block-resolved {
    border-top-color: rgba(46, 160, 67, 0.45) !important;
    border-bottom-color: rgba(46, 160, 67, 0.45) !important;
  }
  .block-result.block-resolved {
    background: rgba(46, 160, 67, 0.10);
  }
  .gutter-block {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    gap: 4px;
    padding: 6px 2px;
    border-bottom: 1px solid rgba(128,128,128,0.12);
  }
  .gutter-block.is-conflict {
    border-top: 1px solid rgba(241, 76, 76, 0.45);
    border-bottom: 1px solid rgba(241, 76, 76, 0.45);
  }
  .gutter-block.is-conflict.block-resolved {
    border-top-color: rgba(46, 160, 67, 0.45);
    border-bottom-color: rgba(46, 160, 67, 0.45);
  }
  .pick-btn {
    border: none;
    border-radius: 3px;
    padding: 2px 6px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    width: 34px;
  }
  .pick-ours { background: #3574f0; color: #fff; }
  .pick-ours:hover { background: #4684ff; }
  .pick-theirs { background: #8957e5; color: #fff; }
  .pick-theirs:hover { background: #9e70f3; }
  .pick-ignore {
    background: rgba(128,128,128,0.25);
    color: var(--vscode-foreground);
    font-weight: 400;
  }
  .pick-ignore:hover { background: rgba(241, 76, 76, 0.55); color: #fff; }
  .result-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: var(--vscode-font-family);
    font-size: 11px;
    opacity: 0.9;
    padding: 0 2px;
    position: sticky;
    left: 6px;
  }
  .reset-link {
    background: transparent;
    border: none;
    color: var(--vscode-textLink-foreground, #1a66d1);
    cursor: pointer;
    font-size: 11px;
    padding: 0;
  }
  .reset-link:hover { text-decoration: underline; }
  .result-editor {
    width: 100%;
    flex: 1;
    background: var(--vscode-editor-background);
    color: var(--vscode-editor-foreground, var(--vscode-foreground));
    border: 1px solid rgba(128,128,128,0.3);
    border-radius: 3px;
    padding: 4px 6px;
    font-family: inherit;
    font-size: inherit;
    line-height: 20px;
    white-space: pre;
    overflow: hidden;
    resize: none;
    outline: none;
  }
  .result-editor:focus { border-color: #3574f0; }
  .line-row { display: flex; height: 20px; line-height: 20px; }
  .ln {
    position: sticky;
    left: 0;
    width: 42px;
    text-align: right;
    padding: 0 8px 0 4px;
    color: var(--vscode-editorLineNumber-foreground, #6e7681);
    background: var(--vscode-editor-background);
    user-select: none;
    flex-shrink: 0;
    z-index: 2;
  }
  .block-ours .ln { background: color-mix(in srgb, var(--vscode-editor-background) 87%, #388bfd); }
  .block-theirs .ln { background: color-mix(in srgb, var(--vscode-editor-background) 86%, #a371f7); }
  .code-text { padding-left: 6px; white-space: pre; }
  .empty-hint {
    padding-left: 48px;
    opacity: 0.45;
    font-style: italic;
    font-family: var(--vscode-font-family);
    font-size: 11.5px;
  }
</style>
</head>
<body>
<div class="page">
  <div class="topbar">
    <span class="file-title" id="fileTitle">三方合并</span>
    <span class="badge badge-warn" id="statusBadge">加载中...</span>
    <button class="btn" id="btnPrev" title="上一处冲突">↑ 上一处</button>
    <button class="btn" id="btnNext" title="下一处冲突">↓ 下一处</button>
    <span class="spacer"></span>
    <button class="btn" id="btnAllOurs">全部采用左侧</button>
    <button class="btn" id="btnAllTheirs">全部采用右侧</button>
    <button class="btn btn-danger" id="btnDeleteFile" style="display:none;" title="接受删除并执行 git rm">🗑 删除文件</button>
    <button class="btn btn-save" id="btnSave">✓ 保存并标记已解决</button>
  </div>

  <div class="delete-banner" id="deleteBanner">
    <span id="deleteBannerText"></span>
    <div class="delete-banner-actions">
      <button class="btn btn-danger" id="btnBannerDelete">🗑 删除文件 (git rm)</button>
      <button class="btn" id="btnBannerKeepEmpty">保存为空文件 (git add)</button>
    </div>
  </div>

  <div class="col-headers">
    <div class="col-h" id="oursHeader">本地 (Ours)</div>
    <div class="col-h act">采纳</div>
    <div class="col-h mid">最终合并结果 (可直接编辑)</div>
    <div class="col-h act">采纳</div>
    <div class="col-h" id="theirsHeader">传入 (Theirs)</div>
  </div>

  <div class="merge-body">
    <div class="pane-scroll" id="oursPane"><div class="pane-inner" id="oursInner"></div></div>
    <div class="gutter-scroll" id="gutterLPane"><div id="gutterLInner"></div></div>
    <div class="pane-scroll mid-pane" id="resultPane"><div class="pane-inner" id="resultInner"></div></div>
    <div class="gutter-scroll" id="gutterRPane"><div id="gutterRInner"></div></div>
    <div class="pane-scroll" id="theirsPane"><div class="pane-inner" id="theirsInner"></div></div>
  </div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  let regions = [];
  let eol = '\\n';
  let conflictCursor = -1;
  let oursDeleted = false;
  let theirsDeleted = false;

  const fileTitle = document.getElementById('fileTitle');
  const statusBadge = document.getElementById('statusBadge');
  const oursHeader = document.getElementById('oursHeader');
  const theirsHeader = document.getElementById('theirsHeader');
  const oursPane = document.getElementById('oursPane');
  const gutterLPane = document.getElementById('gutterLPane');
  const resultPane = document.getElementById('resultPane');
  const gutterRPane = document.getElementById('gutterRPane');
  const theirsPane = document.getElementById('theirsPane');
  const oursInner = document.getElementById('oursInner');
  const gutterLInner = document.getElementById('gutterLInner');
  const resultInner = document.getElementById('resultInner');
  const gutterRInner = document.getElementById('gutterRInner');
  const theirsInner = document.getElementById('theirsInner');
  const btnDeleteFile = document.getElementById('btnDeleteFile');
  const deleteBanner = document.getElementById('deleteBanner');
  const deleteBannerText = document.getElementById('deleteBannerText');

  // Synchronized vertical & horizontal scrolling across all 3 code panes + 2 gutters
  let syncingPane = null;
  function syncFrom(source) {
    if (syncingPane && syncingPane !== source) return;
    syncingPane = source;
    const top = source.scrollTop;
    const left = source.scrollLeft;
    if (source !== oursPane) { oursPane.scrollTop = top; oursPane.scrollLeft = left; }
    if (source !== resultPane) { resultPane.scrollTop = top; resultPane.scrollLeft = left; }
    if (source !== theirsPane) { theirsPane.scrollTop = top; theirsPane.scrollLeft = left; }
    gutterLPane.scrollTop = top;
    gutterRPane.scrollTop = top;
    requestAnimationFrame(() => { syncingPane = null; });
  }
  oursPane.addEventListener('scroll', () => syncFrom(oursPane));
  resultPane.addEventListener('scroll', () => syncFrom(resultPane));
  theirsPane.addEventListener('scroll', () => syncFrom(theirsPane));
  const wheelRelay = (e) => {
    e.preventDefault();
    resultPane.scrollTop += e.deltaY;
    resultPane.scrollLeft += e.deltaX;
  };
  gutterLPane.addEventListener('wheel', wheelRelay, { passive: false });
  gutterRPane.addEventListener('wheel', wheelRelay, { passive: false });

  btnDeleteFile.addEventListener('click', () => vscode.postMessage({ type: 'deleteFile' }));
  document.getElementById('btnBannerDelete').addEventListener('click', () => vscode.postMessage({ type: 'deleteFile' }));
  document.getElementById('btnBannerKeepEmpty').addEventListener('click', () => {
    vscode.postMessage({
      type: 'saveResolved',
      content: '',
      unresolvedCount: 0,
      isDeleteConflict: false
    });
  });

  document.getElementById('btnPrev').addEventListener('click', () => jumpConflict(-1));
  document.getElementById('btnNext').addEventListener('click', () => jumpConflict(1));

  document.getElementById('btnAllOurs').addEventListener('click', () => {
    for (const r of regions) {
      if (r.type === 'conflict') {
        r.resultLines = [...r.oursLines];
        r.resolved = true;
        r.usedOurs = true;
        r.usedTheirs = false;
      }
    }
    render();
  });

  document.getElementById('btnAllTheirs').addEventListener('click', () => {
    for (const r of regions) {
      if (r.type === 'conflict') {
        r.resultLines = [...r.theirsLines];
        r.resolved = true;
        r.usedOurs = false;
        r.usedTheirs = true;
      }
    }
    render();
  });

  document.getElementById('btnSave').addEventListener('click', () => {
    const unresolvedCount = regions.filter(r => r.type === 'conflict' && !r.resolved).length;
    const allLines = [];
    for (const r of regions) {
      allLines.push(...r.resultLines);
    }
    vscode.postMessage({
      type: 'saveResolved',
      content: allLines.join(eol),
      unresolvedCount,
      isDeleteConflict: oursDeleted || theirsDeleted
    });
  });

  window.addEventListener('error', (e) => {
    statusBadge.className = 'badge badge-warn';
    statusBadge.textContent = '渲染异常: ' + (e.message || '未知错误');
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'error') {
      statusBadge.className = 'badge badge-warn';
      statusBadge.textContent = '加载失败';
      resultInner.innerHTML = '<div style="padding:24px;color:#f48771;font-family:var(--vscode-font-family);">加载冲突内容失败：' + escapeHtml(msg.message || '') + '</div>';
      return;
    }
    if (msg.type === 'init') {
      fileTitle.textContent = msg.filePath;
      fileTitle.title = msg.filePath;
      oursHeader.textContent = msg.oursLabel;
      theirsHeader.textContent = msg.theirsLabel;
      oursDeleted = !!msg.oursDeleted;
      theirsDeleted = !!msg.theirsDeleted;
      eol = msg.eol || '\\n';

      const isDeleteConflict = oursDeleted || theirsDeleted;
      btnDeleteFile.style.display = isDeleteConflict ? '' : 'none';
      deleteBanner.classList.toggle('visible', isDeleteConflict);
      if (oursDeleted && theirsDeleted) {
        deleteBannerText.textContent = '⚠ 双方均已删除此文件：可直接点击「删除文件 (git rm)」完成解决。';
      } else if (oursDeleted) {
        deleteBannerText.textContent = '⚠ 删除/修改冲突：本地分支已删除此文件，传入分支修改了此文件。若要接受删除，请点击「删除文件 (git rm)」；若要保留，请在下方选定内容后保存。';
      } else if (theirsDeleted) {
        deleteBannerText.textContent = '⚠ 修改/删除冲突：本地分支修改了此文件，传入分支已删除此文件。若要接受删除，请点击「删除文件 (git rm)」；若要保留，请在下方选定内容后保存。';
      }

      regions = (msg.regions || []).map(r => ({
        ...r,
        usedOurs: false,
        usedTheirs: false
      }));
      conflictCursor = -1;
      render();
    }
  });

  function jumpConflict(delta) {
    const conflictIds = regions.filter(r => r.type === 'conflict').map(r => r.id);
    if (conflictIds.length === 0) return;
    conflictCursor = (conflictCursor + delta + conflictIds.length) % conflictIds.length;
    const el = resultInner.querySelector('[data-region-id="' + conflictIds[conflictCursor] + '"]');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function updateBadge() {
    const remaining = regions.filter(r => r.type === 'conflict' && !r.resolved).length;
    if (remaining === 0) {
      statusBadge.className = 'badge badge-ok';
      statusBadge.textContent = '✓ 所有冲突已解决';
    } else {
      statusBadge.className = 'badge badge-warn';
      statusBadge.textContent = '剩余 ' + remaining + ' 处冲突';
    }
  }

  function renderCodeLines(lines, startLine) {
    if (!lines || lines.length === 0) {
      return '<div class="empty-hint">(空)</div>';
    }
    return lines
      .map((line, i) => '<div class="line-row"><span class="ln">' + (startLine + i + 1) + '</span><span class="code-text">' + escapeHtml(line) + '</span></div>')
      .join('');
  }

  function render() {
    const savedTop = resultPane.scrollTop;
    const savedLeft = resultPane.scrollLeft;
    updateBadge();
    oursInner.innerHTML = '';
    gutterLInner.innerHTML = '';
    resultInner.innerHTML = '';
    gutterRInner.innerHTML = '';
    theirsInner.innerHTML = '';

    for (const r of regions) {
      if (r.type === 'common') {
        const hPx = Math.max(1, r.oursLines.length) * 20 + 9;

        const bO = document.createElement('div');
        bO.className = 'block block-common';
        bO.style.height = hPx + 'px';
        bO.innerHTML = renderCodeLines(r.oursLines, r.oursStart);

        const gL = document.createElement('div');
        gL.className = 'gutter-block';
        gL.style.height = hPx + 'px';

        const bM = document.createElement('div');
        bM.className = 'block block-common';
        bM.style.height = hPx + 'px';
        bM.innerHTML = renderCodeLines(r.resultLines, r.oursStart);

        const gR = document.createElement('div');
        gR.className = 'gutter-block';
        gR.style.height = hPx + 'px';

        const bT = document.createElement('div');
        bT.className = 'block block-common';
        bT.style.height = hPx + 'px';
        bT.innerHTML = renderCodeLines(r.theirsLines, r.theirsStart);

        oursInner.appendChild(bO);
        gutterLInner.appendChild(gL);
        resultInner.appendChild(bM);
        gutterRInner.appendChild(gR);
        theirsInner.appendChild(bT);
        continue;
      }

      const maxLines = Math.max(r.oursLines.length, r.theirsLines.length, r.resultLines.length, 3);
      const hPx = maxLines * 20 + 42;
      const resolvedCls = r.resolved ? ' block-resolved' : '';

      // Left: Ours
      const bO = document.createElement('div');
      bO.className = 'block block-ours' + resolvedCls;
      bO.style.height = hPx + 'px';
      bO.innerHTML = renderCodeLines(r.oursLines, r.oursStart);

      // Left Gutter: >> / x
      const gL = document.createElement('div');
      gL.className = 'gutter-block is-conflict' + resolvedCls;
      gL.style.height = hPx + 'px';
      const btnOurs = document.createElement('button');
      btnOurs.className = 'pick-btn pick-ours';
      btnOurs.textContent = '>>';
      btnOurs.title = r.usedOurs ? '已采纳左侧' : '采纳左侧本地代码（若已选右侧则追加）';
      btnOurs.addEventListener('click', () => {
        if (!r.resolved) {
          r.resultLines = [...r.oursLines];
        } else if (!r.usedOurs) {
          r.resultLines = [...r.resultLines, ...r.oursLines];
        }
        r.usedOurs = true;
        r.resolved = true;
        render();
      });
      const btnIgnoreL = document.createElement('button');
      btnIgnoreL.className = 'pick-btn pick-ignore';
      btnIgnoreL.textContent = '×';
      btnIgnoreL.title = '丢弃此处冲突内容（留空）';
      btnIgnoreL.addEventListener('click', () => {
        r.resultLines = [];
        r.usedOurs = false;
        r.usedTheirs = false;
        r.resolved = true;
        render();
      });
      gL.appendChild(btnOurs);
      gL.appendChild(btnIgnoreL);

      // Middle: Result (editable)
      const bM = document.createElement('div');
      bM.className = 'block-result' + resolvedCls;
      bM.setAttribute('data-region-id', String(r.id));
      bM.style.height = hPx + 'px';

      const resBar = document.createElement('div');
      resBar.className = 'result-bar';
      const label = document.createElement('span');
      if (!r.resolved) {
        label.textContent = '⚠ 点左侧 >> 或右侧 << 选择（也可直接编辑）';
        label.style.color = '#f48771';
      } else {
        const tags = [];
        if (r.usedOurs) tags.push('已选左侧');
        if (r.usedTheirs) tags.push('已选右侧');
        if (tags.length === 0) tags.push('手动/留空');
        label.textContent = '✓ 已解决 (' + tags.join(' + ') + ')';
        label.style.color = '#73c991';
      }
      const resetBtn = document.createElement('button');
      resetBtn.className = 'reset-link';
      resetBtn.textContent = '重置';
      resetBtn.addEventListener('click', () => {
        r.resultLines = [];
        r.resolved = false;
        r.usedOurs = false;
        r.usedTheirs = false;
        render();
      });
      resBar.appendChild(label);
      resBar.appendChild(resetBtn);

      const editor = document.createElement('textarea');
      editor.className = 'result-editor';
      editor.value = r.resultLines.join('\\n');
      editor.placeholder = '点击左侧 >> 或右侧 << 填入最终代码，或直接在此手动编辑...';
      editor.addEventListener('input', () => {
        r.resultLines = editor.value.length === 0 ? [] : editor.value.split('\\n');
        r.resolved = true;
        const newMax = Math.max(r.oursLines.length, r.theirsLines.length, r.resultLines.length, 3);
        const newH = newMax * 20 + 42 + 'px';
        bO.style.height = newH;
        gL.style.height = newH;
        bM.style.height = newH;
        gR.style.height = newH;
        bT.style.height = newH;
        updateBadge();
      });
      bM.appendChild(resBar);
      bM.appendChild(editor);

      // Right Gutter: << / x
      const gR = document.createElement('div');
      gR.className = 'gutter-block is-conflict' + resolvedCls;
      gR.style.height = hPx + 'px';
      const btnTheirs = document.createElement('button');
      btnTheirs.className = 'pick-btn pick-theirs';
      btnTheirs.textContent = '<<';
      btnTheirs.title = r.usedTheirs ? '已采纳右侧' : '采纳右侧传入代码（若已选左侧则追加）';
      btnTheirs.addEventListener('click', () => {
        if (!r.resolved) {
          r.resultLines = [...r.theirsLines];
        } else if (!r.usedTheirs) {
          r.resultLines = [...r.resultLines, ...r.theirsLines];
        }
        r.usedTheirs = true;
        r.resolved = true;
        render();
      });
      const btnIgnoreR = document.createElement('button');
      btnIgnoreR.className = 'pick-btn pick-ignore';
      btnIgnoreR.textContent = '×';
      btnIgnoreR.title = '丢弃此处冲突内容（留空）';
      btnIgnoreR.addEventListener('click', () => {
        r.resultLines = [];
        r.usedOurs = false;
        r.usedTheirs = false;
        r.resolved = true;
        render();
      });
      gR.appendChild(btnTheirs);
      gR.appendChild(btnIgnoreR);

      // Right: Theirs
      const bT = document.createElement('div');
      bT.className = 'block block-theirs' + resolvedCls;
      bT.style.height = hPx + 'px';
      bT.innerHTML = renderCodeLines(r.theirsLines, r.theirsStart);

      oursInner.appendChild(bO);
      gutterLInner.appendChild(gL);
      resultInner.appendChild(bM);
      gutterRInner.appendChild(gR);
      theirsInner.appendChild(bT);
    }

    resultPane.scrollTop = savedTop;
    resultPane.scrollLeft = savedLeft;
    syncFrom(resultPane);
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
