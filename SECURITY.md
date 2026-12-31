# Security

This document describes how AgenticDeck – local-first agentic coding studio protects your data. Every point below is checked against the application source.

## Trust model
- AgenticDeck runs on your computer and can run commands there. Whoever can use its local API can do what you can do.
- The daemon listens on `127.0.0.1` by default. Its API and WebSocket need a random secret token that changes at every start and is kept in a file meant for your user account only (`daemon-auth.json` in the data folder; on Windows the folder's own permissions decide who can read it). Programs running as you can still read that file, so they are trusted.
- Agents act with your user rights. [Workspace trust](#workspace-trust), [approval modes](#approval-modes), permission rules and [baseline safety rules](#baseline-safety-rules) limit what they do without asking. They are not an operating system sandbox: there is an optional [sandbox](#sandbox), **off by default**. Open only repositories you trust.

## Workspace trust
- A folder you add starts **untrusted**. Folders added before this was introduced stay trusted. Trust is set per folder in the banner or under **Chat settings → Security & Sandbox**.
- An untrusted folder can't run Auto-All chats, job chains or schedules, and its repository hooks (`.localcode/hooks.json`) and repository MCP servers (`.mcp.json`) are not loaded. Chats in Ask and Auto-Edit still work.
- Trust doesn't control what the agent CLIs read themselves: their own project settings, such as Claude Code's `.claude/` hooks or Codex's and Antigravity's configuration, work as the CLI decides.

## Approval modes
Each chat has an approval mode. What it means depends on the agent, because Antigravity can't ask you anything while AgenticDeck runs it, and Codex only can through its app-server (used by default when the installed Codex supports it):

| Mode | Local models, Claude Code, Codex | Codex without approval cards | Antigravity |
|---|---|---|---|
| **Ask** | Asks in the chat before editing files or running commands | Read-only sandbox | Edits and commands that aren't already approved are denied |
| **Auto-Edit** | Edits files, asks before running commands | Codex's workspace sandbox: edits and commands in the folder | Edits files; commands that aren't already approved are denied |
| **Auto-All** | Never asks | No sandbox, never asks | Never asks |

**Auto-All removes the approval checks.** Claude Code and Antigravity are started with `--dangerously-skip-permissions`, and Codex without its own sandbox (without approval cards: `--dangerously-bypass-approvals-and-sandbox`). Apart from deny rules and the optional sandbox, the agent can then run any command your user account can, also outside the project folder.

**Defaults**
- A new chat starts in **Ask**. If you start it while another chat is open, it copies that chat's mode.
- **Job chains and schedules start in Auto-Edit.** Auto-All needs a trusted folder with **Allow autonomous Auto-All** turned on; then new chains and schedules start in Auto-All, so that they don't stop to wait for you.
- The separate git worktrees of parallel jobs keep their file changes apart. They are not a sandbox.
- A job chain pauses for your review when a job edits CI workflows, hooks or `package.json` scripts, unless you turn that off for the chain. This checks the files after the job has run, so it doesn't stop the job itself from running them.

**How to change it**
- **Chat:** the shield menu below the message box.
- **Job chain:** before you start it, open the settings of a job in the chain window and choose the mode. Each job has its own.
- **Schedule:** choose the mode in the schedule's agent settings.

A chain waits at every approval until you answer it in the job's chat: in Auto-Edit, that includes commands from a local model, Claude Code or Codex that no allow rule covers. Antigravity, and Codex without approval cards, can't change files in Ask.

## Baseline safety rules
Built-in deny rules, on by default for each folder. They cover a short list of destructive commands (recursive forced deletion of `/` or your home folder, force-pushing to `main` or `master`, raw disk writes, piping a download into a shell) and file access to `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, AgenticDeck's data folder outside the project and `.git/hooks`.

**They are a safety net, not a guarantee.** Command rules compare the text of a command, and the folder rules apply to file tools, not to what a command reads or writes.

| Agent | Baseline rules and your permission rules |
|---|---|
| Local models | Checked before every file tool and command, in every mode |
| Claude Code | Deny rules Claude Code can express are passed to it, in every mode. The full set is checked only when it asks for approval, so Auto-All gets a smaller set |
| Codex with approval cards | Checked when Codex asks, which it does before commands and edits, also in Auto-All |
| Codex without approval cards | Not applied |
| Antigravity | Not applied |

## Secrets in the environment
Before agent CLIs, local-model shell commands, and sandboxed hooks, stdio MCP servers, background processes, verification commands, worktree setup commands, and CLI side questions start, AgenticDeck removes environment variables that look like secrets (cloud, git, package registry and AI provider tokens and keys, matched by name). Each CLI keeps its own provider's variables. This is matching by name, so a secret under an unusual name gets through. When the sandbox is off, hooks, MCP servers, background processes, verification commands and worktree setup commands get your environment unchanged (except per-folder env hygiene when enabled).

## Sandbox
Optional and **off by default**, set per folder under **Chat settings → Security & Sandbox**:
- **bubblewrap** (Linux): system folders are read-only, your home folder is hidden, the project (and a worktree's git folder) is writable, PID namespace is isolated (`--unshare-pid`), and the network is off unless you allow it.
- **Container** (Docker or Podman): the agent runs in a container that sees the project folder, without network unless you allow it. Containers are named and forcibly removed (`rm -f`) on stop or timeout.

What is wrapped when a folder has a sandbox on (all fail closed if the sandbox isn't available):
- **Agent CLI processes** (Claude Code, Codex, Antigravity) and **local-model shell commands**.
- **Commands the app runs itself:** job-chain verification commands (`runVerifyCommand`), trusted worktree setup commands (`.localcode/worktree.json`), and background processes / dev servers (note that dev servers with network off or unpublished container ports cannot be reached from the host).
- **Hooks (`.localcode/hooks.json`):** run in the sandbox with sanitized child environments; a `PreToolUse` hook that cannot start because of the sandbox blocks the tool call instead of letting it through.
- **CLI `/btw` side questions and `claude mcp list`:** run in the sandbox with sanitized child environments and never fall back to running outside.
- **Stdio MCP servers** started by AgenticDeck: run in the folder's sandbox (isolated per folder and sandbox config, terminating the whole process tree on disconnect) unless you explicitly enable the per-server **Runs outside the sandbox** switch. That switch is off by default, ignored for HTTP servers, never set by `.mcp.json` or imports, and automatically reset when `command` or `args` change. Servers started by an agent CLI remain inside that CLI's sandbox.
- **Local models' file tools:** file reads/writes, `@` mentions, workspace skills, embeddings search, directory walks, `rg` (`--no-config --no-follow`) and git tools (`file_path`/`files` checks; `core.hooksPath` disabled with a sandbox on) stay inside the workspace view, including against symlink escapes and symlink swaps between check and open (`O_NOFOLLOW` and `/proc/self/fd` verification on Linux).
- **Read-only tool folders:** per-folder **Read-only tool folders** let bubblewrap or containers mount specific tool directories (for example Node, pnpm or cargo under `$HOME`) read-only. The server rejects relative or missing paths, the filesystem root, the home folder itself, the app data directory, baseline-safety sensitive paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `.git/hooks`), symlinks to them, and any folder containing them, and fails closed if a saved folder later disappears.

What is **not** wrapped:
- **Language servers** (`lsp/client.ts`): still run outside the OS sandbox (when a sandbox is on, `lsp_definition` and `lsp_references` hide locations outside the workspace and `diagnostics` filters `openFiles`).
- **Godot visual checks** (`godot/visual-check.ts`): run Godot directly on the host so it can render with your display/GPU and your `user://` data.
- **HTTP MCP servers** and **stdio MCP servers with "Runs outside the sandbox" enabled** (or started from Settings with no active folder, which are never reused by sandboxed folders).

A CLI needs the network to reach its service, and must be installed and signed in where the sandbox can see it: with the home folder hidden, or in the default container image, it often isn't.

## Limits worth knowing
- Codex runs without approval cards when the installed version doesn't support them (the chat says so under the prompt), when you turn them off in the Codex sign-in window, and always in code reviews and scheduled prompts.
- **Allow All (Auto-All)** on an approval card switches the whole chat to Auto-All (not in an untrusted folder).
- Permission settings you made in Claude Code, Codex or Antigravity themselves still apply, including looser ones.
- Per-folder permission rules are under **Chat settings → Permission rules**. In Codex's read-only plan turns, deny rules for commands don't apply.
- The audit log redacts known secret patterns on a best-effort basis. Treat exported bundles as private.
- For code you don't trust, or for unattended Auto-All runs, use a virtual machine, a container or a separate user account. The built-in sandbox and safety rules don't replace that.

## No telemetry, local storage
- There is no telemetry, analytics or AgenticDeck server.
- AgenticDeck makes these connections without a click:
  - **Fonts:** the interface loads its fonts from Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`), so Google sees your IP address. Offline, it uses your system's fonts.
  - **Agent CLI versions:** a check at start and then daily for the CLIs you have installed. You can turn it off under Settings → Agents.
  - **App updates:** in the desktop app, a check against GitHub releases (`api.github.com/repos/agenticdeck/agenticdeck/releases/latest`) at start and every 6 hours. You can turn it off under Settings → About. Nothing is downloaded or installed until you click Update.
  - **GitHub:** if you are signed in, in the app or through `gh`, it checks that login with GitHub.
  - **Claude model list:** read from Anthropic's public documentation about once a day while a Claude Code chat is open, or when you set up a job chain.
  - **Spell checking:** Electron, which the desktop app is built on, may download a dictionary for your language from Google.
- Everything else comes from what you use or turn on: agent CLIs, model servers, MCP servers, GitHub, chat sync, phone alerts (ntfy or your browser's push service) and downloads. Agent CLIs also make connections of their own, which their vendors document.
- Chats and settings are stored in a SQLite database inside the data folder: `local_code_data/` next to the portable exe or AppImage, or `~/.local_code`.

## Requests to the local API
- API and WebSocket requests need the per-launch token described under [Trust model](#trust-model). `/api/health` answers without it, with minimal data. The phone remote uses its own device cookie.
- An `Origin`, when sent, must be exactly the address the request went to. `null`, `file:` and other local ports are refused, over HTTP and WebSocket.
- `Host` must be `localhost`, `127.0.0.1` or `[::1]` (or the address the daemon was started on), which stops DNS rebinding.
- API requests that a browser marks as coming from another site are refused, also without an `Origin`.
- The app can't be shown in a frame.

## Phone remote
- Off by default. It is a separate listener on the local network, and every page, API call and WebSocket needs a paired device.
- Pairing codes have 8 characters, last 10 minutes, work once and are dropped after 5 wrong tries.
- A device gets a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie. Only its SHA-256 hash is stored.
- Revoking a device also closes its open connections.
- Pairing, device management, token protection and CLI installs can only be changed on the PC.
- The connection is plain HTTP: use it on a network you trust, or through a VPN such as Tailscale. [Tailscale Serve](README.md#phone-remote-over-tailscale) adds HTTPS.

## Saved tokens
- GitHub tokens, the OpenAI-compatible API key and the chat sync passphrase are in `credentials.enc.json`, encrypted with AES-256-GCM.
- In the desktop app the key is protected by the system keychain (Windows DPAPI, macOS Keychain, KWallet or GNOME Keyring). Files from older versions move to it on first use, with a new key.
- Without a keychain, or when you turn on **Portable data folder**, the key is in `.key` in the same folder. Whoever can read that folder can then open the tokens. Settings → About shows which protection is active.
- Where the keychain isn't available, protected tokens are neither read nor overwritten. Files from another computer are kept under an `.unreadable-…` name.
- Agent CLIs (Claude Code, Antigravity, Codex) keep their own logins in their own places. AgenticDeck doesn't copy or store them.
- To show whether you are signed in, AgenticDeck asks the CLI. For older Claude Code versions without `claude auth status`, it opens `~/.claude/.credentials.json` and only checks whether a login is in it. The content isn't kept, shown or sent.
- The GitHub CLI (`gh`) is different, because AgenticDeck shares its login. If you haven't signed in to GitHub in the app, it asks `gh` for its token when it needs one. The one-click GitHub setup signs `gh` in with the token you gave AgenticDeck and makes `gh` git's sign-in helper for `github.com`.

## Git
- The GitHub token reaches git through the environment, and only for `https://github.com`. Other hosts never get it. It is not written to `.git/config` or process arguments. This needs git 2.31 or newer.
- Branch names, bases and URLs that git would read as options are refused.

## Encrypted chat sync
- Chats are encrypted on your computer (scrypt, AES-256-GCM) before they are pushed. GitHub sees the number, size and dates of chats, and computer names, not their text.

## Downloads
- llama.cpp, whisper.cpp and the GitHub CLI are checked against the SHA-256 that GitHub publishes for the release file, and Node.js against its `SHASUMS256.txt`. Without a checksum, or with a different one, nothing is unpacked.
- AgenticDeck self-updates download only from this repository's official GitHub release URLs and verify the executable against `SHA256SUMS.txt` (and the GitHub release digest when present) before replacing the running binary. Without a matching checksum, the download is deleted and nothing is replaced.
- Speech models and the search model have fixed SHA-256 hashes in the source. Other Hugging Face models are checked against the hash Hugging Face lists.
- These checks find damaged or swapped files. They don't protect against a publisher whose own account was taken over.
- Agent CLIs are installed with their vendors' official install commands over HTTPS, and only after a click.

## Content shown in the app
- Chat text is shown without raw HTML. Images from the internet appear as links, so showing a reply contacts no other server.
- Links open in the system browser only for `http`, `https` and `mailto`.
- File tools of local models refuse paths, and links inside the folder, that lead out of the workspace.

## Verifying downloads
Release files are built by GitHub Actions from a version tag, and each release includes `SHA256SUMS.txt`.

**Windows (PowerShell):**
```powershell
Get-FileHash .\AgenticDeck-win-x64.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```
The hash must match the line for `AgenticDeck-win-x64.exe` (case does not matter).

**Linux / Steam Deck:**
```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

**Build provenance:** releases built by this repository's release workflow also have a signed attestation, checked with the GitHub CLI:
```bash
gh attestation verify <file> --repo agenticdeck/agenticdeck
```

## Reporting a vulnerability
Please **do not open a public issue** for security problems. Use GitHub's private reporting instead: **Security → Report a vulnerability** on this repository (<https://github.com/agenticdeck/agenticdeck/security/advisories/new>). Include the AgenticDeck version, your OS and steps to reproduce. We aim to reply within 7 days.
