# Git-JetStyle

> **Clean, lightweight, JetBrains-style Git workflow for VS Code** — built for developers who love the Git experience in Rider, IntelliJ IDEA, and WebStorm.

English | [简体中文](https://github.com/wangboy91/vscode-ext/blob/main/extensions/git-jetstyle/README.zh-CN.md)

---

## Preview

### Branches, Side-by-Side Diff (`<<` One-Click Apply) & 3-Column SVG Git History

![Branches, Side-by-Side Diff, and Git History Log](media/screenshots/branches-diff-history.png)

### Commit Tree, JetBrains File Context Menu & Per-File History Filter

![Commit Tree, File Context Menu, and File History](media/screenshots/commit-and-history.png)

---

## Highlights

1. **Unified Full-Height Sidebar (`Commit` · `Branches` · `Multi-Repo` · `Diff`)**
   - Activity Bar icon with real-time uncommitted change badge.
   - 2-row compact header with current branch switcher (`Ctrl+Alt+B` / `⌘+⌥+B`) and responsive **Pull / Push / Sync** buttons showing ahead/behind counts.
   - Low-energy auto-watching: filters noisy paths (`node_modules`, `.cache`, `*.log`, `.DS_Store`, etc.), monitors `.git/HEAD` & `.git/index`, coalesces bursts, and throttles when the sidebar is hidden.

2. **JetBrains-Style Commit Panel & Context Menu**
   - Toggle between **Compact Folder Tree** and **Flat List** with checkbox-based selective commit, **Amend**, recent commit message reuse, and **Commit** / **Commit & Push** (`Ctrl+Enter` / `⌘+Enter`).
   - Full cross-platform right-click menu on files & folders (Windows / macOS / Linux):
     - Open File (Jump to Source), Show Diff, **Compare with Branch or Tag...**, **Show File / Folder History**
     - Reveal in VS Code Explorer, **Reveal in File Explorer / Finder (macOS)**
     - Copy Relative / Full Path, Rollback File / Folder, Delete File.

3. **JetBrains-Style Branch Tree & Actions**
   - Automatic `/` folder grouping (e.g. `feature/team/task`), instant search, and star-to-pin favorites.
   - Double-click to checkout (with **Smart Checkout** stash-and-migrate or **Force Checkout** on conflicts), right-click for Checkout & Rebase, Checkout & Update, Compare with Current (with Cherry-Pick), Compare with Working Tree, Merge, Rebase, Worktree, Rename, and Delete.

4. **Side-by-Side Diff with `<<` One-Click Hunk Apply**
   - Synchronized side-by-side diff with independent bottom horizontal scrollbars, cross-file navigation (`Alt+←` / `Alt+→`), and hunk jump (`Alt+↑` / `Alt+↓`).
   - Click **`<<`** on any change hunk to apply code directly from the target branch into your working tree (with Undo support).

5. **Left | Result | Right 3-Way Merge Editor**
   - Classic 5-column JetBrains merge layout with **`>>`** / **`<<`** accept buttons, **`×`** ignore buttons, live editable center pane, and explicit handling for delete/modify (`UD` / `DU`) conflicts.

6. **Git History Log (SVG DAG Graph)**
   - 3-column bottom panel (expandable to editor tab): branch filter, continuous Bézier SVG commit graph, commit details & changed files, per-file/folder history filter, and full right-click actions (Cherry-pick, Checkout, Compare with Working Tree, Reset Soft/Mixed/Hard, Revert, New Branch, New Tag).

7. **Multi-Repo & Subtree Collaboration**
   - Auto-discovers independent `.git` repos in workspace folders and detects Monorepo subdirectory remotes (Subtree sync) with background remote checks, fast pull/merge, and safe snapshot push.

## Extension Settings

Search `Git-JetStyle` in VS Code Settings:

- `gitJetStyle.gitPath`: Path to `git` executable (default: `"git"`).
- `gitJetStyle.defaultFileViewMode`: Default commit view mode (`"tree"` | `"list"`).
- `gitJetStyle.showStatusBarBranch`: Show branch quick-switcher in Status Bar (default: `true`).
- `gitJetStyle.showActivityBarBadge`: Show uncommitted change count badge on Activity Bar icon (default: `true`).
- `gitJetStyle.subrepoPushMode`: Subrepo sync algorithm (`"commit-tree"` | `"subtree"`).
- `gitJetStyle.subrepoMappings` / `gitJetStyle.ignoredSubrepoRemotes`: Customize or ignore subdirectory remote mappings.

## License

This project is licensed under the [MIT License](https://github.com/wangboy91/vscode-ext/blob/main/extensions/git-jetstyle/LICENSE) — free to use, modify, distribute, and use commercially.
