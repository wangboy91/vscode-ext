# Git-JetStyle

> 干净、轻量、不花里胡哨的 **JetBrains 风格 Git 插件**，专为习惯 Rider / IntelliJ IDEA / WebStorm Git 交互的 VS Code 用户打造。

[English](https://github.com/wangboy91/vscode-ext/blob/main/extensions/git-jetstyle/README.md) | 简体中文

---

## 界面预览

### 分支树右键菜单 + 并排差异对比（`<<` 一键合入）+ 底部三栏 SVG 历史日志

![分支树、并排差异对比与历史日志](media/screenshots/branches-diff-history.png)

### 极简提交树 + 文件右键完整菜单 + 单文件历史筛选

![提交树、文件右键菜单与单文件历史](media/screenshots/commit-and-history.png)

---

## 核心功能

1. **统一全高侧边栏（提交 · 分支 · 多仓 · 差异）**
   - 左侧活动栏图标实时显示未提交更改数量角标（Badge）。
   - 顶部紧凑双行布局：当前分支快捷入口（`Ctrl+Alt+B` / `⌘+⌥+B`）+ 自适应 **拉取 / 推送 / 同步** 按钮，实时显示领先/落后提交数。
   - **低能耗自动监听**：自动过滤 `node_modules`、`.cache`、`*.log`、`.DS_Store` 等高频噪音，精准监听 `.git/HEAD` 与 `.git/index`，展开时防抖合并、收起时自动降频省电。

2. **极简提交面板 & 完整文件右键菜单**
   - 支持 **紧凑路径树** 与 **平铺列表** 两种视图，复选框按需勾选提交，支持 **修正上次提交 (Amend)**、历史提交消息复用、**提交 / 提交并推送**（`Ctrl+Enter` / `⌘+Enter`）。
   - 文件/目录右键菜单全面适配 Windows / macOS / Linux：
     - **打开文件（跳转到源）**、**显示差异 (Diff)**、**与分支或标签比较...**、**显示文件/目录历史记录**
     - **在资源管理器中定位**、**在文件资源管理器 / 访达 (Finder) 中显示**
     - **复制相对路径 / 绝对路径**、**回滚单文件 / 整个目录更改**、**删除文件**。

3. **JetBrains 风格分支树 & 完整操作**
   - 按 `/` 自动折叠目录树（如 `feature/team/task`），支持搜索过滤与星标收藏置顶。
   - 双击快捷签出（遇到冲突时支持 **智能签出** 自动暂存迁移或 **强制签出**）；右键支持签出并变基、签出并更新、与当前分支比较（支持 Cherry-Pick）、与工作树比较、合并、变基、新建工作树（Worktree）、重命名、删除（含远程分支）。

4. **跨分支并排 Diff + `<<` 一键合入代码**
   - 左右并排同步滚动 + 独立底部横向滚动条，支持跨文件翻页（`Alt+←` / `Alt+→`）与差异块跳转（`Alt+↑` / `Alt+↓`）。
   - 中间槽提供 **`<<`** 按钮，点一下即可把对方分支的代码块直接合入本地工作区并保存，支持随时撤销。

5. **左 | 中 | 右 三方冲突合并器（3-Way Merge）**
   - 经典三栏布局（本地 | 可实时编辑的最终结果 | 传入），提供 **`>>`** / **`<<`** 采纳与 **`×`** 丢弃按钮，并针对删除/修改冲突（`UD` / `DU`）提供明确处理引导。

6. **Git 提交历史日志（SVG DAG 分支图）**
   - 底部 3 栏布局（支持一键放大到主编辑区）：分支筛选、连续贝塞尔曲线 SVG 提交图、单文件/目录历史过滤、提交改动文件与详情预览，以及完整右键菜单（Cherry-pick、签出、与工作树比较、Reset Soft/Mixed/Hard、Revert、新建分支/标签）。

7. **多仓协同（Subtree 子仓 + 独立多仓）**
   - 自动识别工作区中的多个独立 `.git` 仓库及 Monorepo 子目录远程仓，切换页签自动联网检查远端更新，支持一键拉取合并与安全快照推送。

## 插件设置（Extension Settings）

在 VS Code 设置中搜索 `Git-JetStyle` 即可自定义：

- `gitJetStyle.gitPath`：Git 可执行文件路径（默认 `"git"`）。
- `gitJetStyle.defaultFileViewMode`：提交面板默认视图（`"tree"` | `"list"`，默认 `"tree"`）。
- `gitJetStyle.showStatusBarBranch`：在底部状态栏显示当前 Git 分支快捷入口（默认 `true`）。
- `gitJetStyle.showActivityBarBadge`：在活动栏图标显示未提交更改数量角标（默认 `true`）。
- `gitJetStyle.subrepoPushMode`：多仓协同推送模式（`"commit-tree"` | `"subtree"`）。
- `gitJetStyle.subrepoMappings` / `gitJetStyle.ignoredSubrepoRemotes`：自定义或忽略子仓远程映射。

## 开源协议

本项目基于最宽松的 [MIT License](https://github.com/wangboy91/vscode-ext/blob/main/extensions/git-jetstyle/LICENSE) 开源，允许免费自由使用、修改、分发及商业用途。
