import * as vscode from 'vscode';
import { computeDiffHunks, DiffHunk, splitLines } from '../git/diffUtils';
import { DiffFileEntry, GitService } from '../git/gitService';

export class DiffPanel {
  private static currentPanel: DiffPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private files: DiffFileEntry[] = [];
  private currentIndex = 0;
  private leftRef: string | undefined; // undefined = Working Tree; string = historical commit ref (read-only)
  private targetRef = 'HEAD';
  private undoStack: Map<string, string[]> = new Map();
  private onActiveFileChanged?: (index: number) => void;
  private isWebviewReady = false;
  private isDisposed = false;

  private constructor(
    private readonly getGitService: () => GitService | undefined,
    private readonly onFileModified: () => void,
    onActiveFileChanged: ((index: number) => void) | undefined,
    initialState: { targetRef: string; leftRef?: string; files: DiffFileEntry[]; currentIndex: number }
  ) {
    this.onActiveFileChanged = onActiveFileChanged;
    this.targetRef = initialState.targetRef;
    this.leftRef = initialState.leftRef;
    this.files = initialState.files;
    this.currentIndex = initialState.currentIndex;

    this.panel = vscode.window.createWebviewPanel(
      'gitJetStyle.diffPanel',
      'Git-JetStyle: 差异对比',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    this.panel.onDidDispose(() => {
      this.isDisposed = true;
      DiffPanel.currentPanel = undefined;
    });

    this.panel.webview.onDidReceiveMessage(async (msg) => {
      if (this.isDisposed) {
        return;
      }
      const git = this.getGitService();
      if (!git) {
        return;
      }

      try {
        switch (msg.type) {
          case 'ready':
            this.isWebviewReady = true;
            await this.sendCurrentFile('first');
            break;
          case 'selectFile':
            if (typeof msg.index === 'number' && msg.index >= 0 && msg.index < this.files.length) {
              this.currentIndex = msg.index;
              this.onActiveFileChanged?.(this.currentIndex);
              await this.sendCurrentFile(msg.focusHunk === 'last' ? 'last' : 'first');
            }
            break;
          case 'refresh':
            await this.sendCurrentFile();
            break;
          case 'applyHunkFromRight': {
            await this.applyHunk(msg.hunkId);
            break;
          }
          case 'applyAllFromRight': {
            const entry = this.files[this.currentIndex];
            if (!entry) {
              return;
            }
            const leftBefore = git.getWorkingTreeFileContent(entry.path);
            this.pushUndo(entry.path, leftBefore);
            const rightText = await git.getFileContentAtRef(this.targetRef, entry.targetPath || entry.oldPath || entry.path);
            git.writeWorkingTreeFileContent(entry.path, rightText);
            await this.sendCurrentFile();
            this.onFileModified();
            break;
          }
          case 'undo': {
            const entry = this.files[this.currentIndex];
            if (!entry) {
              return;
            }
            const stack = this.undoStack.get(entry.path);
            if (stack && stack.length > 0) {
              const prev = stack.pop()!;
              git.writeWorkingTreeFileContent(entry.path, prev);
              await this.sendCurrentFile();
              this.onFileModified();
            }
            break;
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Git-JetStyle Diff: ${message}`);
      }
    });

    this.panel.webview.html = this.getHtml();
  }

  static async show(
    getGitService: () => GitService | undefined,
    targetRef: string,
    files: DiffFileEntry[],
    initialIndex: number,
    onFileModified: () => void,
    onActiveFileChanged?: (index: number) => void,
    leftRef?: string
  ): Promise<void> {
    if (files.length === 0) {
      vscode.window.showInformationMessage(`没有任何文件差异`);
      return;
    }

    const clampedIndex = Math.max(0, Math.min(initialIndex, files.length - 1));
    const createdNow = !DiffPanel.currentPanel || DiffPanel.currentPanel.isDisposed;
    if (createdNow) {
      DiffPanel.currentPanel = new DiffPanel(getGitService, onFileModified, onActiveFileChanged, {
        targetRef,
        leftRef,
        files,
        currentIndex: clampedIndex
      });
      DiffPanel.currentPanel.onActiveFileChanged?.(clampedIndex);
      return;
    }

    const inst = DiffPanel.currentPanel!;
    inst.onActiveFileChanged = onActiveFileChanged;
    inst.leftRef = leftRef;
    inst.targetRef = targetRef;
    inst.files = files;
    inst.currentIndex = clampedIndex;
    inst.panel.reveal(vscode.ViewColumn.Active);
    inst.onActiveFileChanged?.(inst.currentIndex);
    if (inst.isWebviewReady) {
      await inst.sendCurrentFile('first');
    }
  }

  static async selectFileByIndex(index: number): Promise<void> {
    const inst = DiffPanel.currentPanel;
    if (!inst) {
      return;
    }
    if (index >= 0 && index < inst.files.length) {
      inst.panel.reveal(vscode.ViewColumn.Active);
      inst.currentIndex = index;
      inst.onActiveFileChanged?.(inst.currentIndex);
      await inst.sendCurrentFile('first');
    }
  }

  private pushUndo(filePath: string, content: string): void {
    const stack = this.undoStack.get(filePath) || [];
    stack.push(content);
    if (stack.length > 30) {
      stack.shift();
    }
    this.undoStack.set(filePath, stack);
  }

  private async applyHunk(hunkId: number): Promise<void> {
    const git = this.getGitService();
    const entry = this.files[this.currentIndex];
    if (!git || !entry) {
      return;
    }

    const leftText = git.getWorkingTreeFileContent(entry.path);
    const rightText = await git.getFileContentAtRef(this.targetRef, entry.targetPath || entry.oldPath || entry.path);
    const hunks = computeDiffHunks(leftText, rightText);
    const target = hunks.find((h) => h.id === hunkId);
    if (!target || target.type !== 'change') {
      return;
    }

    this.pushUndo(entry.path, leftText);

    const eol = leftText.includes('\r\n') ? '\r\n' : '\n';
    const leftLines = splitLines(leftText);
    const updatedLines = [
      ...leftLines.slice(0, target.leftStart),
      ...target.rightLines,
      ...leftLines.slice(target.leftStart + target.leftLines.length)
    ];
    const newContent = updatedLines.join(eol);

    git.writeWorkingTreeFileContent(entry.path, newContent);
    await this.sendCurrentFile();
    this.onFileModified();
  }

  private async sendCurrentFile(focusHunk?: 'first' | 'last'): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    const git = this.getGitService();
    const entry = this.files[this.currentIndex];
    if (!git || !entry) {
      return;
    }

    const isReadOnlyCommitDiff = typeof this.leftRef === 'string';
    const leftText = isReadOnlyCommitDiff
      ? (this.leftRef ? await git.getFileContentAtRef(this.leftRef, entry.oldPath || entry.path) : '')
      : git.getWorkingTreeFileContent(entry.path);
    const rightText = await git.getFileContentAtRef(this.targetRef, entry.targetPath || entry.path);
    if (this.isDisposed) {
      return;
    }
    const hunks: DiffHunk[] = computeDiffHunks(leftText, rightText);
    const fileName = entry.path.split('/').pop() || entry.path;

    this.panel.title = `差异: ${fileName} (${this.currentIndex + 1}/${this.files.length})`;

    await this.panel.webview.postMessage({
      type: 'render',
      leftLabel: isReadOnlyCommitDiff
        ? (this.leftRef ? `🔒 ${this.leftRef.slice(0, 7)} (父提交): ${entry.oldPath || entry.path}` : '(新增文件)')
        : `当前版本: ${entry.path}`,
      targetRef: isReadOnlyCommitDiff ? `${this.targetRef.slice(0, 7)} (当前提交)` : this.targetRef,
      readOnly: isReadOnlyCommitDiff,
      files: this.files,
      currentIndex: this.currentIndex,
      currentFile: entry,
      hunks,
      focusHunk,
      canUndo: !isReadOnlyCommitDiff && (this.undoStack.get(entry.path)?.length || 0) > 0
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
    gap: 6px;
    padding: 6px 10px;
    background: var(--vscode-titleBar-activeBackground, var(--vscode-sideBar-background));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    flex-shrink: 0;
  }
  .btn {
    background: transparent;
    color: var(--vscode-foreground);
    border: 1px solid transparent;
    border-radius: 4px;
    padding: 3px 8px;
    font-size: 12px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .btn:hover:not(:disabled) {
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.2));
  }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-outline {
    border-color: var(--vscode-panel-border, rgba(128,128,128,0.35));
  }
  .file-select {
    background: var(--vscode-dropdown-background);
    color: var(--vscode-dropdown-foreground);
    border: 1px solid var(--vscode-dropdown-border, rgba(128,128,128,0.3));
    border-radius: 4px;
    padding: 3px 6px;
    font-size: 12px;
    max-width: 340px;
  }
  .sep {
    width: 1px;
    height: 16px;
    background: var(--vscode-panel-border, rgba(128,128,128,0.3));
    margin: 0 2px;
  }
  .spacer { flex: 1; }
  .diff-count {
    font-size: 12px;
    opacity: 0.8;
    padding: 2px 8px;
    border-radius: 10px;
    background: var(--vscode-badge-background, rgba(128,128,128,0.2));
  }
  .pane-headers {
    display: grid;
    grid-template-columns: 1fr 42px 1fr;
    background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    font-size: 12px;
    flex-shrink: 0;
  }
  .pane-header {
    padding: 5px 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pane-header.center {
    text-align: center;
    border-left: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    border-right: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    opacity: 0.65;
  }
  .diff-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 42px minmax(0, 1fr);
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
  .gutter-scroll {
    overflow: hidden;
    height: 100%;
    background: var(--vscode-editorGutter-background, rgba(128,128,128,0.06));
    border-left: 1px solid rgba(128,128,128,0.18);
    border-right: 1px solid rgba(128,128,128,0.18);
    user-select: none;
  }
  .pane-inner {
    min-width: max-content;
    width: 100%;
  }
  .diff-row {
    display: flex;
    height: 20px;
    line-height: 20px;
    white-space: pre;
  }
  .gutter-row {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 20px;
    line-height: 20px;
  }
  .col-ln {
    position: sticky;
    left: 0;
    width: 46px;
    flex-shrink: 0;
    text-align: right;
    padding: 0 8px 0 4px;
    color: var(--vscode-editorLineNumber-foreground, #6e7681);
    background: var(--vscode-editor-background);
    user-select: none;
    border-right: 1px solid rgba(128,128,128,0.12);
    z-index: 2;
  }
  .col-code {
    padding: 0 12px 0 8px;
    white-space: pre;
    flex: 1;
  }
  .row-del { background: rgba(241, 76, 76, 0.16); }
  .row-add { background: rgba(46, 160, 67, 0.20); }
  .row-mod-left { background: rgba(56, 139, 253, 0.16); }
  .row-mod-right { background: rgba(46, 160, 67, 0.18); }
  .row-empty { background: rgba(128, 128, 128, 0.06); }
  .row-del .col-ln { background: color-mix(in srgb, var(--vscode-editor-background) 84%, #f14c4c); }
  .row-add .col-ln { background: color-mix(in srgb, var(--vscode-editor-background) 80%, #2ea043); }
  .row-mod-left .col-ln { background: color-mix(in srgb, var(--vscode-editor-background) 84%, #388bfd); }
  .row-mod-right .col-ln { background: color-mix(in srgb, var(--vscode-editor-background) 82%, #2ea043); }
  .apply-btn {
    background: #2e7d32;
    color: #fff;
    border: none;
    border-radius: 3px;
    padding: 1px 6px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    line-height: 16px;
  }
  .apply-btn:hover { background: #388e3c; transform: scale(1.06); }
  .no-diff {
    grid-column: 1 / -1;
    padding: 40px;
    text-align: center;
    opacity: 0.65;
    font-family: var(--vscode-font-family);
  }
</style>
</head>
<body>
<div class="page">
  <div class="topbar">
    <button class="btn" id="btnPrevHunk" title="上一处差异 (Alt+↑)">↑</button>
    <button class="btn" id="btnNextHunk" title="下一处差异 (Alt+↓)">↓</button>
    <span class="sep"></span>
    <button class="btn" id="btnPrevFile" title="上一个文件 (Alt+←)">←</button>
    <span id="fileCounter" style="font-size:12px;min-width:74px;text-align:center;">0/0 个文件</span>
    <button class="btn" id="btnNextFile" title="下一个文件 (Alt+→)">→</button>
    <select class="file-select" id="fileSelect"></select>
    <span class="spacer"></span>
    <span class="diff-count" id="diffCount">0 个差异</span>
    <button class="btn btn-outline" id="btnUndo" disabled title="撤销上次 << 合入">↶ 撤销</button>
    <button class="btn btn-outline" id="btnApplyAll" title="用右侧分支内容完全覆盖当前工作区文件">≪ 全部采用右侧</button>
    <button class="btn" id="btnRefresh" title="刷新对比">↻</button>
  </div>

  <div class="pane-headers">
    <div class="pane-header" id="leftHeader">当前版本</div>
    <div class="pane-header center">合入</div>
    <div class="pane-header" id="rightHeader">目标分支</div>
  </div>

  <div class="diff-body" id="diffBody">
    <div class="pane-scroll" id="leftPane"><div class="pane-inner" id="leftInner"></div></div>
    <div class="gutter-scroll" id="gutterPane"><div id="gutterInner"></div></div>
    <div class="pane-scroll" id="rightPane"><div class="pane-inner" id="rightInner"></div></div>
  </div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  let state = null;
  let changeHunkIds = [];
  let activeHunkCursor = -1;

  const btnPrevHunk = document.getElementById('btnPrevHunk');
  const btnNextHunk = document.getElementById('btnNextHunk');
  const btnPrevFile = document.getElementById('btnPrevFile');
  const btnNextFile = document.getElementById('btnNextFile');
  const fileCounter = document.getElementById('fileCounter');
  const fileSelect = document.getElementById('fileSelect');
  const diffCount = document.getElementById('diffCount');
  const btnUndo = document.getElementById('btnUndo');
  const btnApplyAll = document.getElementById('btnApplyAll');
  const btnRefresh = document.getElementById('btnRefresh');
  const leftHeader = document.getElementById('leftHeader');
  const rightHeader = document.getElementById('rightHeader');
  const leftPane = document.getElementById('leftPane');
  const gutterPane = document.getElementById('gutterPane');
  const rightPane = document.getElementById('rightPane');
  const leftInner = document.getElementById('leftInner');
  const gutterInner = document.getElementById('gutterInner');
  const rightInner = document.getElementById('rightInner');

  // Synchronized vertical & horizontal scrolling across Left, Center Gutter, and Right panes
  let syncingFrom = null;
  leftPane.addEventListener('scroll', () => {
    if (syncingFrom === 'right') return;
    syncingFrom = 'left';
    gutterPane.scrollTop = leftPane.scrollTop;
    rightPane.scrollTop = leftPane.scrollTop;
    rightPane.scrollLeft = leftPane.scrollLeft;
    requestAnimationFrame(() => { syncingFrom = null; });
  });
  rightPane.addEventListener('scroll', () => {
    if (syncingFrom === 'left') return;
    syncingFrom = 'right';
    gutterPane.scrollTop = rightPane.scrollTop;
    leftPane.scrollTop = rightPane.scrollTop;
    leftPane.scrollLeft = rightPane.scrollLeft;
    requestAnimationFrame(() => { syncingFrom = null; });
  });
  gutterPane.addEventListener('wheel', (e) => {
    e.preventDefault();
    leftPane.scrollTop += e.deltaY;
    leftPane.scrollLeft += e.deltaX;
  }, { passive: false });
  gutterInner.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-apply-hunk]') : null;
    if (btn) {
      vscode.postMessage({ type: 'applyHunkFromRight', hunkId: Number(btn.getAttribute('data-apply-hunk')) });
    }
  });

  btnPrevFile.addEventListener('click', () => {
    if (state && state.currentIndex > 0) {
      vscode.postMessage({ type: 'selectFile', index: state.currentIndex - 1 });
    }
  });
  btnNextFile.addEventListener('click', () => {
    if (state && state.currentIndex < state.files.length - 1) {
      vscode.postMessage({ type: 'selectFile', index: state.currentIndex + 1 });
    }
  });
  fileSelect.addEventListener('change', () => {
    vscode.postMessage({ type: 'selectFile', index: Number(fileSelect.value) });
  });
  btnRefresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  btnUndo.addEventListener('click', () => vscode.postMessage({ type: 'undo' }));
  btnApplyAll.addEventListener('click', () => vscode.postMessage({ type: 'applyAllFromRight' }));

  function jumpHunk(delta) {
    if (!state) return;
    if (changeHunkIds.length === 0) {
      // No diff hunks in current file -> directly step to next/prev file
      if (delta > 0 && state.currentIndex < state.files.length - 1) {
        vscode.postMessage({ type: 'selectFile', index: state.currentIndex + 1, focusHunk: 'first' });
      } else if (delta < 0 && state.currentIndex > 0) {
        vscode.postMessage({ type: 'selectFile', index: state.currentIndex - 1, focusHunk: 'last' });
      }
      return;
    }

    if (delta > 0) {
      if (activeHunkCursor < changeHunkIds.length - 1) {
        activeHunkCursor++;
        scrollToActiveHunk('smooth');
      } else if (state.currentIndex < state.files.length - 1) {
        // Cross-file jump to next file's first diff hunk
        vscode.postMessage({ type: 'selectFile', index: state.currentIndex + 1, focusHunk: 'first' });
      }
    } else {
      if (activeHunkCursor > 0) {
        activeHunkCursor--;
        scrollToActiveHunk('smooth');
      } else if (state.currentIndex > 0) {
        // Cross-file jump to previous file's last diff hunk
        vscode.postMessage({ type: 'selectFile', index: state.currentIndex - 1, focusHunk: 'last' });
      }
    }
  }

  function scrollToActiveHunk(behavior) {
    if (activeHunkCursor < 0 || activeHunkCursor >= changeHunkIds.length) return;
    const id = changeHunkIds[activeHunkCursor];
    const el = leftInner.querySelector('[data-hunk-start="' + id + '"]');
    if (el) {
      el.scrollIntoView({ behavior: behavior || 'smooth', block: 'center' });
    }
  }
  btnPrevHunk.addEventListener('click', () => jumpHunk(-1));
  btnNextHunk.addEventListener('click', () => jumpHunk(1));

  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); jumpHunk(1); }
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); jumpHunk(-1); }
    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); btnPrevFile.click(); }
    if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); btnNextFile.click(); }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'render') {
      state = msg;
      render();
    }
  });

  function render() {
    const { files, currentIndex, currentFile, targetRef, hunks, canUndo } = state;
    fileCounter.textContent = (currentIndex + 1) + '/' + files.length + ' 个文件';
    btnPrevFile.disabled = currentIndex <= 0;
    btnNextFile.disabled = currentIndex >= files.length - 1;
    btnUndo.disabled = !canUndo;

    fileSelect.innerHTML = '';
    files.forEach((f, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = '[' + f.status + '] ' + f.path;
      if (idx === currentIndex) opt.selected = true;
      fileSelect.appendChild(opt);
    });

    leftHeader.textContent = state.leftLabel || ('当前版本: ' + currentFile.path);
    rightHeader.textContent = '🔒 ' + targetRef;

    changeHunkIds = hunks.filter(h => h.type === 'change').map(h => h.id);
    activeHunkCursor = -1;
    diffCount.textContent = changeHunkIds.length + ' 个差异';
    btnApplyAll.disabled = !!state.readOnly || changeHunkIds.length === 0;
    btnApplyAll.style.display = state.readOnly ? 'none' : '';
    btnUndo.style.display = state.readOnly ? 'none' : '';

    leftInner.innerHTML = '';
    gutterInner.innerHTML = '';
    rightInner.innerHTML = '';

    if (hunks.length === 0 || (hunks.length === 1 && hunks[0].type === 'equal' && hunks[0].leftLines.length === 0)) {
      leftInner.innerHTML = '<div class="no-diff">文件内容为空或完全一致</div>';
      return;
    }

    const htmlL = [];
    const htmlG = [];
    const htmlR = [];

    for (const h of hunks) {
      if (h.type === 'equal') {
        for (let i = 0; i < h.leftLines.length; i++) {
          htmlL.push('<div class="diff-row"><span class="col-ln">' + (h.leftStart + i + 1) + '</span><span class="col-code">' + escapeHtml(h.leftLines[i]) + '</span></div>');
          htmlG.push('<div class="gutter-row"></div>');
          htmlR.push('<div class="diff-row"><span class="col-ln">' + (h.rightStart + i + 1) + '</span><span class="col-code">' + escapeHtml(h.rightLines[i]) + '</span></div>');
        }
      } else {
        const maxRows = Math.max(h.leftLines.length, h.rightLines.length, 1);
        const isPureAdd = h.leftLines.length === 0;
        const isPureDel = h.rightLines.length === 0;

        for (let i = 0; i < maxRows; i++) {
          const hasL = i < h.leftLines.length;
          const hasR = i < h.rightLines.length;

          const leftCls = hasL ? (isPureDel ? 'row-del' : 'row-mod-left') : 'row-empty';
          const rightCls = hasR ? (isPureAdd ? 'row-add' : 'row-mod-right') : 'row-empty';

          htmlL.push(
            '<div class="diff-row ' + leftCls + '"' + (i === 0 ? ' data-hunk-start="' + h.id + '"' : '') + '>'
            + '<span class="col-ln">' + (hasL ? String(h.leftStart + i + 1) : '') + '</span>'
            + '<span class="col-code">' + (hasL ? escapeHtml(h.leftLines[i]) : '') + '</span></div>'
          );

          if (i === 0 && !state.readOnly) {
            htmlG.push('<div class="gutter-row"><button class="apply-btn" data-apply-hunk="' + h.id + '" title="将右侧此块代码合入当前工作区">&lt;&lt;</button></div>');
          } else {
            htmlG.push('<div class="gutter-row"></div>');
          }

          htmlR.push(
            '<div class="diff-row ' + rightCls + '">'
            + '<span class="col-ln">' + (hasR ? String(h.rightStart + i + 1) : '') + '</span>'
            + '<span class="col-code">' + (hasR ? escapeHtml(h.rightLines[i]) : '') + '</span></div>'
          );
        }
      }
    }

    leftInner.innerHTML = htmlL.join('');
    gutterInner.innerHTML = htmlG.join('');
    rightInner.innerHTML = htmlR.join('');

    if (changeHunkIds.length > 0 && state.focusHunk) {
      activeHunkCursor = state.focusHunk === 'last' ? changeHunkIds.length - 1 : 0;
      requestAnimationFrame(() => scrollToActiveHunk('auto'));
    } else {
      leftPane.scrollTop = 0;
      gutterPane.scrollTop = 0;
      rightPane.scrollTop = 0;
    }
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
