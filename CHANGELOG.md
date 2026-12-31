# Changelog

What changed for users in each release, written by hand. Releases before 0.13.0 are described on the [releases page](https://github.com/agenticdeck/agenticdeck/releases).

## 0.19.0

### New
- **Automatic phase review:** when a plan phase finishes its job chain, AgenticDeck can run approved `auto` checks, test the result in a throwaway worktree, have another agent review the diff against every check, run fix rounds on failures, and surface manual or unverified items under **Needs you** and Activity attention cards.
- **Hands-off plans:** plans can advance automatically between phases (`when-clean`, `wait`, or `always`) with per-plan job and time limits, between-phase plan update proposals shown as a diff before you accept or dismiss them, phase reports, revert-based **Undo phase**, and push alerts when a plan finishes or needs you.
- **Edit unstarted chain jobs:** change the agent, model, or effort of pending jobs inside a running chain while new jobs wait until you finish editing.

### Fixed
- **Chain waiting visibility:** jobs held back until another chat in the same folder finishes now show their waiting state in the sidebar and chain panel, and resumed chains pick up manual turns cleanly.
- **Plans refresh feedback:** clicking **Refresh** in the Plans tab now confirms when plans were re-read even if nothing changed.
- **Linux Flatpak sandboxes:** prevents orphaned Flatpak sandbox processes on Linux by wrapping them with `--die-with-parent`.

## 0.18.0

No downloads were published for 0.15.0 to 0.17.0, so their changes (listed below under 0.17.0 and 0.16.1) arrive with this release too.

### New
- **Plans tab:** create, save and follow multi-phase project plans (`docs/plans/<name>.md`), start a phase directly into a chat or job chain, and jump between plans and their chats with clickable plan badges.
- **Antigravity quota groups:** shows each Antigravity quota group separately on the usage meter and Activity board.

### Fixed
- **Windows workspace paths:** file tools, search and diagnostics now work cleanly in folders reached through Windows 8.3 short paths (such as `%TEMP%`) or aliased paths.

## 0.17.0

No downloads were published for 0.15.0 to 0.16.1, so their changes (listed below under 0.16.1) arrive with this release too.

### New
- **Start screen:** an empty chat now starts from what you want to get done.
- **Chain forecast before you start:** **Run as chain** previews planned work and finish times.
- **Read-only tool folders:** each folder can let the OS sandbox read extra tool folders.
- **Agent CLI compatibility check:** notices when an installed agent CLI may not work well with this version.

### Safety
- **The sandbox covers more:** verification commands, worktree setup, background processes, local hooks, CLI side questions and MCP servers run inside it when it is on. An MCP server can be given a host exception.
- **Local-model file, search and git tools stay inside the workspace view** of the sandbox.

## 0.16.1

Everything new since 0.14.1. No downloads were published for 0.15.0, 0.15.1 or 0.16.0, so their changes are here too.

### Changes to check after updating
- **New folders start untrusted.** Until you trust one (the banner, or **Chat settings → Security & Sandbox**), it can't run Auto-All chats, job chains or schedules, and its repository hooks and repository MCP servers aren't loaded. Folders you already had stay trusted.
- **New job chains and schedules start in Auto-Edit, not Auto-All.** In Auto-Edit, local models, Claude Code and Codex still ask before running commands, so an unattended chain can wait for you. To run in Auto-All, turn on **Allow autonomous Auto-All** for the folder.
- **Existing Auto-All schedules and chains need that switch too.** Until you turn it on, those schedules are skipped and those chain jobs don't start, including in folders you already had.
- **Dangerous commands are blocked, also in Auto-All** (see below).
- **Chains pause on sensitive changes:** edits to CI workflows, hooks or `package.json` scripts wait for your review.

### Safety
- **Baseline safety rules:** commands such as `rm -rf /`, force-pushing to `main` or piping a download into a shell are blocked, and file tools are kept out of credential folders such as `~/.ssh` and `~/.aws`. This is a safety net, not a guarantee: it works with local models, Claude Code (a smaller set in Auto-All) and Codex with approval cards, not with Antigravity. You can turn it off per folder.
- **Fewer secrets for agents:** tokens and API keys in environment variables are removed before agent CLIs and local-model shell commands run. Each CLI keeps its own provider's keys.
- **Optional sandbox, off by default:** run agent CLIs and local-model commands in bubblewrap (Linux) or in a Docker or Podman container. If the sandbox you chose isn't available, the turn doesn't start.
- **Local API token:** the app's local API now needs a secret token that changes at every start, so other users of the computer can't use it.

### Job chains and automation
- **Pull Request delivery:** a finished chain can push its work and open or update a Pull Request with a summary, and can wait for the CI checks.
- **Verification gate:** run a check command, such as your tests, and have failures sent back to the job to fix.
- **Audit log:** export a chain's prompts, commands and results as a bundle, or copy a summary. Known secret patterns are redacted, but treat the files as private.
- **Headless runner:** `local_code run-chain` runs a job chain without the app, for CI and containers, with a runner container image you build from the source.
- **Phone alerts:** get a notification when a chat needs approval, a chain pauses or a turn fails, through ntfy or Web Push (which needs HTTPS). Off until you turn it on.

### Agents and chats
- **Codex approvals:** Codex chats now ask in the chat and follow your permission rules, when the installed Codex supports it.
- **Two-model Approve Plan:** plan with one agent or model and let another carry it out.
- **Project memory:** notes in `.localcode/memory.md` are given to local models in every chat of the folder, with optional automatic capture before a chat is compacted.
- **Trusted worktree setup:** commands in `.localcode/worktree.json` run in new worktrees after you review and trust them. Local `.env` and `.worktreeinclude` files are copied too.
- **Ready-made extras:** one-click Context7 documentation MCP and a set of starter skills.
- **`/btw` and Activity:** several side-question cards stay collapsible and scrollable, and the Activity board shows 5-hour windows with shorter reset times.
- **Rulesets:** rules that apply only to matching paths, shorter replies by default and an optional visual style section.

### Local models
- **Getting started:** a welcome card helps you pick a folder, sign in to a CLI or download a starter model that suits your hardware.
- **Helper model:** an optional small second model writes commit messages and Pull Request drafts, and answers side questions. Off by default.
- **Faster and longer chats:** the prompt cache is kept on disk and reused, `q8_0` KV-cache quantization is on by default where safe, and older tool output is trimmed from the context.
- **Better edits and navigation:** hash-anchored editing, quieter shell output, go-to-definition, references and symbol search.
- **Lighter MCP:** tool descriptions load when needed, and you're warned when a server's tools change.

### Other
- **Phone remote:** can be added to your phone's home screen.
- **Shell output compression:** optional one-click install of rtk for your CLI agents.
- **Cleanup:** stopping a turn also stops the processes it started. On Linux, the model and voice engines run separately from the app in systemd scopes.

## 0.14.1

### In-app updates
- **One-click self-update:** AgenticDeck can now update itself in place on Windows (portable `.exe`) and Linux / Steam Deck (`.AppImage`), keeping your shortcuts and `local_code_data/` folder intact.
- **Automatic checks & alerts:** checks GitHub releases at startup and every 6 hours (you can turn this off under **Settings → About**), shows available updates in the notifications bell and **Settings → About** with release notes and download progress, and lets you skip a version or update later.
- **Verified downloads:** nothing downloads or installs until you click **Update & restart**, every download is checked against the release's `SHA256SUMS.txt`, and active chats are confirmed before restarting.

### Chat & code review
- **Local images & file links:** local image links in chats open in an in-app preview lightbox, and other local file links reveal the file in your system file manager.
- **Import graph for local models & reviews:** local models can inspect which files import a file and which tests cover it (`code_impact`), and code reviews now check impacted importers and call out unnecessary over-building.
- **Job chains:** resuming a chain now recovers cleanly if a worktree folder was removed, and cleans up removed worktrees after a push failure.

## 0.14.0

Published as source only, without downloads. Its changes are listed under 0.14.1.

## 0.13.5

### Steam Deck Gaming Mode
- **GitHub and Antigravity:** your logins now work in Gaming Mode too. SteamOS doesn't start its keychain there, so AgenticDeck starts it while the app is open.
- **Wallet with a password:** if you gave your KDE wallet a password, these logins stay locked in Gaming Mode. The app now says "Locked in Gaming Mode" instead of showing you as signed out. Use Desktop Mode for them.

## 0.13.4

### Steam Deck Gaming Mode
- **Keyboard:** Steam's on-screen keyboard no longer types every letter twice or opens on each click in a text field. Open it with **STEAM + X**.
- **Dropdowns:** the model picker and every other dropdown now stay open on the first click. Gaming Mode used to close most of them at once.
- **Local models:** the llama.cpp engine no longer crashes when a model loads in Gaming Mode.
- **Commands:** output no longer fills with `ld.so` errors when the app is started from Steam.
- **GitHub:** Gaming Mode has no system keychain, so saved tokens stay locked there. Signing in now says so at once, instead of failing after you approved it in the browser. Use Desktop Mode for GitHub.

## 0.13.3

### Open source
- AgenticDeck's source is now public under AGPL-3.0-or-later. Each release adds one commit with the source it is built from.
- The Windows and Linux files are built by this repository's own workflow and carry signed build provenance. [How to verify a download](https://github.com/agenticdeck/agenticdeck#verify-a-download)

### Security
- **Saved tokens:** the desktop app now protects their key with the system keychain where one is available. Settings → About shows which protection is active. To carry the data folder to another computer, turn on **Portable data folder**, which keeps the key in that folder.
- **Local API:** requests from other local ports, sandboxed pages and foreign host names are refused, and the app can't be shown in a frame.
- **GitHub sign-in:** git now gets your GitHub token only for `https://github.com`, never for another host. This needs git 2.31 or newer.
- **Downloads:** engines, voice tools, models, Node.js and the GitHub CLI are checked against a SHA-256 hash before they are used.
- **Phone remote:** revoking a phone now also closes its open connections.
- **Local models:** file tools no longer follow links that lead out of the workspace.

### Local models
- **Memory:** the default context now fits the memory that is free. Before, a model could use up all memory on a Steam Deck and take the system down. AgenticDeck also asks before loading a model that doesn't fit in memory shared with the GPU.
- **Model folders:** an added folder is saved and scanned at once, and `~` works in its path.
- **Missing engine:** My models now says when the llama.cpp engine isn't installed and offers to install it.

## 0.13.2

Published as source only, without downloads. Its changes are listed under 0.13.3.

## 0.13.1

Published as source only, without downloads. Its changes are listed under 0.13.3.

## 0.13.0

Published as source only (AGPL-3.0-or-later), without downloads. Its changes are listed under 0.13.3.
