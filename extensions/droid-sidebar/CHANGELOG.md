# Changelog

## 0.2.4

- Fixed deleting a session from the history popover not removing it when backed by local `~/.factory/sessions/` files (now deletes `<sessionId>.jsonl` and `.settings.json` so deleted sessions stay removed).
- Improved `/limits` modal layout (prevents bottom buttons from being clipped) and wired the terminal button to automatically launch `droid` and enter `/limits`.

## 0.2.3

- Upgraded `/` inspection commands (`/skills`, `/models`, `/mcp`, `/status`, `/cost`, `/cwd`, `/limits`, `/doctor`, `/help`) to render in a dedicated interactive **Command Modal** instead of cluttering the chat timeline.
- Added `/doctor` command backed by real `droid doctor` CLI execution.
- Removed unsolicited external browser confirmation popups on `/limits`; the modal now shows live session usage with explicit buttons to open Droid TUI in terminal or Factory Billing in browser.

## 0.2.2

- Added `/limits`, `/sessions`, and `/terminal` (launches native Droid CLI TUI in VS Code terminal resuming the current session) to the `/` slash command palette.
- Improved `/` command search ranking so command name prefix/substring matches (e.g. `/li` -> `/limits`, `/billing`, `/fault-line`) strictly take priority over description matches.

## 0.2.1

- Reorganized the composer bottom toolbar to match Codex's layout: slash commands, attachments, and autonomy/approval mode on the left; model selector, reasoning effort, and rounded action/send buttons on the right.
- Widened autonomy/model dropdown widths so labels no longer clip against the caret.

## 0.2.0

- Added `/` slash command palette in the composer (triggered by typing `/` or clicking the command icon) with keyboard navigation (`↑`/`↓`/`Enter`/`Tab`/`Esc`) and instant search.
- Dynamically loads Droid custom commands (`droid.list_commands`) and all enabled Skills (`droid.list_skills`), grouped cleanly with a one-click eye icon to open and inspect `SKILL.md` / command files directly in VS Code.
- Implemented built-in slash commands: `/status`, `/skills`, `/mcp`, `/models`, `/cost`, `/compact` (via native `droid.compact_session`), `/new`, `/clear`, `/history`, `/cwd`, `/settings`, `/account`, `/billing`, and `/help`.

## 0.1.9

- Added `@` mention autocomplete popover in the composer to reference **other Droid sessions** (automatically injects their conversation context from `~/.factory/sessions/` into the current prompt) as well as **workspace files**, with full keyboard navigation (`↑`/`↓`/`Enter`/`Tab`/`Esc`).

## 0.1.8

- Added **Steer (立即插队)** alongside **Queue (排队等待)** while Droid is working: press `Enter` (or click `↑`) to queue after the current turn, or press `Ctrl+Enter` (or click `⚡ 插队`) to interrupt and immediately execute your new instruction.
- Upgraded the queued-messages banner to preview queued instruction text and include a one-click `立即插队` button.

## 0.1.7

- Added full `droid.ask_user` (`AskUser`) interactive question card support with single/multi-select options, descriptions, custom text input, and exact `{ cancelled, answers }` JSON-RPC responses (fixes `Error: AskUser cancelled`).
- Added live streaming thinking/reasoning block (`思考过程`) and live-expanded tool execution groups while Droid is working, both automatically collapsing once the step/turn completes.

## 0.1.6

- Fixed stuck spinning tool items (e.g. `正在运行: Script`) when an upstream model connection error or timeout interrupts a turn; running tool items are now cleanly finalized on error or idle.
- Rendered Droid `systemNotice` messages (such as model timeout notices) as warning banners instead of user message bubbles.

## 0.1.5

- Updated autonomy level selector labels to clearly describe each mode (`手动审批 · 每次询问`, `Auto (低) · 仅自动改文件`, `Auto (中) · 常规命令自动`, `Auto (高) · 允许所有命令`).
- Fixed `off` autonomy mode to send `autonomyMode: "normal"` and `interactionMode: "normal"` so manual approval prompts always trigger reliably.

## 0.1.4

- Fixed `droid.request_permission` protocol handling: now renders Droid's native `params.options` dynamically and responds with the exact `selectedOption` value (`proceed_once`, `proceed_always`, `cancel`, etc.) required by Factory Droid CLI.
- Improved permission approval card to display the extracted command/tool summary and risk level cleanly instead of raw JSON.

## 0.1.3

- Enhanced macOS & Linux Droid CLI discovery: probes interactive login shells (`zsh`/`bash`/`sh` `-ilc` and `-lc`) to pick up `~/.zshrc` / `~/.bashrc` / nvm / fnm / Homebrew / Linuxbrew / Volta / Mise / asdf paths, and injects the resolved binary directory into child `PATH`.

## 0.1.2

- Improved cross-platform Droid CLI auto-discovery: probes common install locations (`~/.factory/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, Scoop/WinGet/npm shims), runs login-shell `command -v droid` / Windows `where.exe droid`, and supports `.cmd`/`.bat` shims on Windows.
- Added a direct "设置路径" shortcut button on the connection error banner.

## 0.1.1

- Added image attachment support: paste screenshots (`Ctrl+V`), drag & drop images, or pick local image files, sent natively to Droid via `droid.add_user_message` `images`.
- Added thumbnail previews in the composer and user message bubbles (including history reload).
- Added Codex-style floating session history popover with search (`搜索最近聊天`) and automatic discovery of local Factory Droid CLI sessions (`~/.factory/sessions/`).

## 0.1.0

- Initial release of **Droid Sidebar** with Codex-style sidebar UI powered by Factory Droid CLI `stream-jsonrpc`.
- Streaming Markdown replies, collapsible tool execution groups, session history & resume, model/autonomy/reasoning pickers, inline permission approvals, and VS Code file/diff integration.
