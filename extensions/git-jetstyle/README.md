# Git-JetStyle

干净、轻量、不花里胡哨的 **JetBrains 风格 Git 插件**，专为习惯 Rider / IntelliJ IDEA / WebStorm Git 交互的 VS Code 用户打造。

## 核心功能

1. **分支树弹窗 & 侧边栏（Branches）**
   - 点击左下角状态栏当前分支或按 `Ctrl+Alt+B`（macOS: `Cmd+Alt+B`）一键打开。
   - 按 `/` 自动折叠成目录树（如 `feature/wangbo1/tdp`），支持**搜索过滤**和**星标收藏置顶**。
   - 点击分支弹出二级菜单：签出、新建分支、合并、变基、推送、重命名、删除，以及**「显示与工作树的差异」**。

2. **跨分支并排 Diff + `<<` 一键合入代码**
   - 顶部支持 `← 2/15 个文件 →` 顺序翻页（快捷键 `Alt+←` / `Alt+→`）和 `↑ / ↓` 差异块跳转（`Alt+↑` / `Alt+↓`）。
   - 左右并排对比当前工作区与目标分支，中间提供 **`<<`** 按钮，点一下即可把对方分支的代码块直接合入本地工作区并保存，支持撤销。

3. **极简提交面板（Commit）**
   - 树状目录展示本地更改，**复选框勾选**要提交的文件（告别繁琐手动 Stage）。
   - 支持 **修正上次提交 (Amend)**、历史提交消息下拉复用、**「提交」** 与 **「提交并推送」** 双按钮（`Ctrl+Enter` 快捷提交）。
   - 存在合并冲突时自动置顶提示，一键打开三方合并器。

4. **左中右三方冲突合并器（3-Way Merge）**
   - 经典三栏布局：**左（本地）| 中（最终结果，支持实时手动编辑）| 右（传入）**。
   - 左右带 **`>>`** / **`<<`** 采纳按钮和 **`×`** 丢弃按钮，支持单选或按顺序同时采纳两边。
   - 点击右上角 **「✓ 保存并标记已解决」** 自动写回文件并 `git add`。

## 本地安装使用

1. 在 VS Code 扩展面板右上角点 `...` → **从 VSIX 安装...**
2. 选择本项目打包生成的 `git-jetstyle-0.1.0.vsix` 即可使用。

## 发布到 VS Code Marketplace

1. 将 `package.json` 中的 `"publisher": "your-publisher-id"` 改为你在 [Visual Studio Marketplace](https://marketplace.visualstudio.com/manage) 注册的 Publisher ID。
2. 运行登录并发布：
   ```bash
   npx @vscode/vsce login <your-publisher-id>
   npx @vscode/vsce publish
   ```
