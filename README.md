# VS Code Extensions Monorepo (`vscode-ext`)

个人自定义 VS Code 插件合集，按插件目录独立维护、构建与发布。

## 目录结构

```text
vscode-ext/
└── extensions/
    └── droid-sidebar/   # Factory Droid CLI 的 Codex 风格原生侧边栏插件 (wangboy91.droid-sidebar)
```

## 插件列表

| 插件目录 | 插件名称 | Marketplace ID | 说明 |
| :--- | :--- | :--- | :--- |
| `extensions/droid-sidebar` | **Droid Sidebar** | `wangboy91.droid-sidebar` | 基于 Factory Droid CLI `stream-jsonrpc` 的 Codex 风格侧边栏聊天与历史会话插件 |

## 开发与打包（以 `droid-sidebar` 为例）

```powershell
cd extensions/droid-sidebar
bun install
bun run typecheck
bun esbuild.mjs
bun ./node_modules/@vscode/vsce/vsce package --no-dependencies
```
