# Changelog

All notable changes to **Git-JetStyle** will be documented in this file.

## [0.2.5] - 2026-12-03

### Fixed
- 修复「删除/修改」类合并冲突（`DU` / `UD` / `DD`）在三方合并面板中误把删除保存为 0 字节空文件并 `git add` 的问题：
  - 新增删除冲突自动识别（明确标注哪一侧已删除）。
  - 将 **「删除文件 (`git rm`)」** 与 **「保存为空文件 (`git add`)」** 拆分为两个独立明确动作，防止误留空文件。
  - 若在删除冲突中最终结果为空且点击保存，会弹窗强制二选一确认。

## [0.2.4] - 2026-12-02

### Fixed
- 修复三方合并器（3-Way Merge）Webview 脚本中换行符转义导致的“一直显示加载中...”无法渲染的问题。
- 修复含空格文件名在 `git status` 中带多余双引号（如 `"短剧画风20张原图/..."`）的问题。
- 优化删除/修改类合并冲突（`UD` / `DU`）的三方内容读取容错。

## [0.2.3] - 2026-12-02

### Added
- 新增 VS Code 插件设置项（`Git-JetStyle`）：
  - `gitJetStyle.gitPath`：自定义 Git 可执行文件路径
  - `gitJetStyle.defaultFileViewMode`：变更文件默认展示模式（`tree` / `list`）
  - `gitJetStyle.showStatusBarBranch`：控制底部状态栏分支入口显隐
  - `gitJetStyle.showActivityBarBadge`：控制左侧活动栏未提交数量角标显隐
- 补齐 Marketplace 上架元数据（`publisher`、`repository`、`homepage`、`bugs`、`CHANGELOG.md`）。

## [0.2.2] - 2026-12-02

### Added
- 左侧活动栏 **Git-JetStyle** 图标支持实时显示未提交更改数量角标（Badge）。
- 当前分支按钮左侧新增快捷下拉菜单，集成 **拉取 (Pull)**、**推送 (Push)**、**同步 (Sync)** 及领先/落后提交数提示。

## [0.2.1] - 2026-12-02

### Changed
- 左侧面板整合为单一全高页签视图（`提交` / `分支`），点击当前分支按钮可一键切换视图模式。
- 变更文件新增 **树形（紧凑路径自动合并）** 与 **列表** 视图切换。

## [0.2.0] - 2026-12-02

### Added
- 补齐 JetBrains Rider 风格完整分支二级菜单（签出并变基、签出并更新、与当前分支比较、新建工作树、更新、删除远程分支等）。
- 新增独立 **分支比较面板**（提交记录双向对比 + 一键 Cherry-Pick + 差异文件列表）。
- 优化浅色/深色主题自适应配色。

## [0.1.0] - 2026-12-02

### Added
- 首个可用版本：分支树面板、复选框提交面板、跨分支并排 Diff（支持 `<<` 一键合入代码）、左中右三方冲突合并器。
