<div align="center">

<img src="docs/assets/logo.png" alt="" width="72">

# AgenticDeck

### Your agents write the code. AgenticDeck gets the job finished.

[![Latest release](https://img.shields.io/github/v/release/agenticdeck/agenticdeck?label=latest%20release)](https://github.com/agenticdeck/agenticdeck/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux-blue)
![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)

<a href="https://github.com/agenticdeck/agenticdeck/releases/latest/download/AgenticDeck-win-x64.exe"><img src="https://img.shields.io/badge/Download%20for-Windows-0078D6?style=for-the-badge&logo=windows" alt="Download for Windows" height="48"></a>
&nbsp;
<a href="https://github.com/agenticdeck/agenticdeck/releases/latest/download/AgenticDeck-x86_64.AppImage"><img src="https://img.shields.io/badge/Download%20for-Linux%20%26%20Steam%20Deck-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Download for Linux &amp; Steam Deck" height="48"></a>

**[Visit the landing page →](https://agenticdeck.dev/)**

<img src="docs/assets/forecast.png" alt="The Dashboard showing five planned chain jobs with finish ranges, a timeline, and a quota warning that Claude Code's 5-hour limit is likely during Job 3 and will move to Codex." width="900">

</div>

---

**Give it a list of jobs. It runs them across Claude Code, Codex, Antigravity and local models, warns you before a usage limit, and can switch agents, run your tests and open the PR. All from your own Windows or Linux computer.**

> See it in action: [videos and screenshots on the landing page](https://agenticdeck.dev/).

## Why AgenticDeck

- **Work that outlasts usage limits.** Job chains run prompts sequentially or in parallel git worktrees and merge them back. At a usage limit, they wait for the reset or let up to three backup agents take over. AgenticDeck has to stay open while a chain or schedule runs.
- **Usage forecast before you run out.** The Dashboard estimates finish ranges and quota burn from your past runs (with no extra model calls), warning which job is likely to hit a 5-hour or weekly limit.
- **Checks, safety rails and PR delivery.** Add an optional test gate before a worktree merges (off by default), pause automatically on sensitive files, run a read-only AI code review, and deliver a finished chain as a Pull Request with CI check watching.
- **One chat, zero lock-in.** Hand a chat over mid-task with the conversation, branch, changed files and recent commits—or click **Continue in terminal** to drop back into the native CLI anytime.
- **Local models, ready out of the box.** Pick a model and go—AgenticDeck downloads both the local model and the llama.cpp engine for you and runs them natively, with no third-party app required.
- **Tested on Steam Deck & Linux.** Portable single-file AppImage that never touches immutable SteamOS system files, with offline whisper.cpp voice input, encrypted GitHub chat sync and optional LAN/Tailscale phone remote.

## Agent CLI vs AgenticDeck

| Task | Agent CLI | AgenticDeck |
|---|---|---|
| **Single chat** | One terminal session with one vendor's CLI | Runs the official CLI underneath, with git checkpoints, hunk review and Continue in terminal |
| **Multi-step work** | You wait for each turn and send the next prompt by hand | Job chains run ordered or parallel worktree jobs, each in a fresh chat, and merge them back |
| **Usage limits** | Stops mid-task until you notice and restart | Predicts run-out on the Dashboard, then waits for the reset or hands off to up to 3 backup agents |
| **Switching agents** | Copy-paste context into another tool | One-click handover with conversation, branch, changed files and commits—including local models |
| **Checks & delivery** | Run tests, review diffs and open PRs manually | Optional test gate before merge, pause on sensitive files, read-only AI review and PR delivery with CI wait |
| **Devices** | Tied to one terminal on one machine | Encrypted GitHub chat sync between PC and Steam Deck, plus optional LAN/Tailscale phone remote |

## Who it's for

**A good fit if** you are one developer who uses several coding agents or local models on your own Windows or Linux computer, and wants chats, job chains and code review in one place.

**Not the right tool if** you need:
- **A team server:** there are no shared accounts, roles (RBAC), single sign-on or central audit log. Each person runs their own copy.
- **A hosted agent platform:** AgenticDeck runs coding agents on your computer. It isn't a framework or cloud service for building and hosting your own agents.
- **Strong isolation out of the box:** agents run with your user's rights, and the optional sandbox is off by default. For code you don't trust, use a virtual machine, a container or a separate user account. [Security details](SECURITY.md).

In a team, you can still deliver a chain's work as a Pull Request, or run chains in your own CI with the headless runner.

## Security at a glance

- **Local daemon with per-launch token:** listens on `127.0.0.1` by default; every HTTP and WebSocket request requires a random secret token created at each launch (`daemon-auth.json`) and rejects cross-origin browser requests.
- **Workspace trust & Auto-Edit default:** new folders start untrusted (blocking job chains, schedules, Auto-All, repository hooks and repository MCP servers until you trust the folder). New chats start in **Ask**; job chains and schedules start in **Auto-Edit**, and autonomous **Auto-All** requires a separate per-folder opt-in.
- **Optional OS sandbox (off by default):** per-folder **bubblewrap** (Linux), **Docker** or **Podman** sandbox wrapping agent CLIs, local-model commands and file tools, hooks, verification and worktree setup commands, background processes, `/btw` side questions and stdio MCP servers. Fails closed when enabled; for untrusted code, use a VM or container.
- **Zero telemetry, encrypted local tokens:** no AgenticDeck account or server. Saved GitHub and API tokens use AES-256-GCM (protected by the OS keychain where available) and GitHub chat sync is end-to-end encrypted. Full threat model and limits: [SECURITY.md](SECURITY.md).

## Everything in AgenticDeck

AgenticDeck is a single portable desktop app (`.exe` on Windows, `.AppImage` on Linux and Steam Deck) covering multi-agent chats, parallel job chains, usage forecasting, local GGUF models, code review, game/web dev tools and encrypted sync.

<details>
<summary>Expand the full feature list</summary>

### Agents and chats
- **Four kinds of agent:** Local models, Claude Code, Codex and Antigravity, with a model picker for each.
- **Agent handover:** Switch agents mid-chat, or write a handover prompt you can edit first.
- **Import CLI history:** Find your existing Claude Code, Codex and Antigravity sessions and carry them on as chats.
- **Continue in terminal:** Open a cloud agent's chat in its own CLI, then bring the new messages back.
- **Clear failures:** A failed turn says what went wrong and offers Retry.
- **Sign-in and CLI updates:** Sign in to the CLIs from the app and hear about new versions. You decide when to update.
- **Side questions:** `/btw` asks something without disturbing the main task.
- **Plan first & two-model Approve Plan:** Keep a chat read-only while a strong model asks clarifying questions and proposes a plan, then approve it to start building—optionally routing execution straight to a faster, cheaper or local model.

### Automation
- **Plans tab:** Create, save and follow multi-phase project plans (`docs/plans/<name>.md`), launch a phase directly into a chat or job chain, and jump between plans and their chats with clickable plan badges.
- **Job chains:** Run a list of prompts, each in a new chat with its own agent, model and effort.
- **Parallel jobs:** Independent jobs run side by side in separate git worktrees and merge back, automatically copying `.env` and any files listed in `.worktreeinclude` so builds and tests work right away.
- **Verification gates:** Optionally run a check command (such as tests or typecheck) before a job chain finishes, stopping on failure so broken work doesn't land silently.
- **Usage-limit handling:** Wait for the reset, or let up to three backup agents take over in your order.
- **Pause on sensitive changes:** A chain stops for your review when a job edits CI workflows, hooks or `package.json` scripts.
- **Pull Request delivery:** End a chain by pushing its work to a Pull Request with a summary, and optionally wait for its CI checks.
- **Audit bundle:** Export what a chain asked, ran and changed, with secrets redacted on a best-effort basis.
- **Headless runner:** `local_code run-chain` runs a chain without the app, for CI and containers, with a [runner container image](dev-docs/HEADLESS_RUNNER.md) you build from the source.
- **Run as chain:** Turn an agent's plan into a chain straight from its reply.
- **Schedules:** Start a prompt or chain once, daily, on weekdays or every few hours while the app is open.
- **Message queue:** Line up a message for when another chat finishes in the same folder.

### Writing prompts
- **Voice input:** Click, hold or press Ctrl+Shift+M to dictate. It can also translate your speech to English.
- **Attachments:** Drag, drop or paste images and files.
- **@ mentions:** Point at files, folders, the current diff or a running process's logs.
- **Slash commands:** Change model or effort, compact, clear or undo, and use your CLI's own skills.
- **Saved prompts:** Keep reusable prompts in the repo and run them from the `/` menu.
- **Shared drafts:** Unsent text follows you between the PC and your phone.

### Local models
- **Guided start:** A welcome card helps you pick a folder, sign in to a CLI or download a starter model sized for your hardware.
- **Built-in engine:** Downloads local models and runs llama.cpp natively on CUDA, Vulkan or the CPU—no third-party app required. Enables safe `q8_0` KV-cache quantization by default with smarter memory-fit sizing so longer contexts fit in less VRAM.
- **Model downloads:** Get GGUF models from Hugging Face, or use the ones LM Studio already has.
- **Models bigger than your VRAM:** Mixture-of-Experts models can keep their busiest parts on the GPU and the rest in RAM: automatic with CUDA, optional with Vulkan.
- **Fit hints:** See which models fit in your GPU, which will lean on RAM and which will be slow, before you load them.
- **Speculative decoding:** Optional per model, with no separate draft model. Compare the speeds on your own machine and apply the fastest.
- **Measured speed:** Each reply shows how fast the model read and wrote, in tokens per second.
- **Other servers:** LM Studio, Ollama, vLLM, OpenRouter or any OpenAI-compatible endpoint.
- **Repo map:** A compact outline of your project, so small models search less.
- **Search by meaning:** An optional index finds code by what it does.
- **Code diagnostics & LSP navigation:** Errors from your language server go back to the model after each edit, alongside LSP symbol navigation (go-to-definition, references and workspace symbols).
- **Helper model:** An optional small second model writes commit messages and Pull Request drafts and answers side questions.
- **Project memory:** Notes in `.localcode/memory.md` carry over between local chats in a folder.
- **Lean context & reliable edits:** Hash-anchored file editing (`hashline`), built-in quiet shell output filtering, observation masking of older tool outputs and KV-cache-friendly plan reminders reduce token waste and keep edits accurate.
- **Subagents, skills and hooks:** Delegate a task, load skills and run hook scripts you trust.
- **Repeat-loop guard:** Detects when a local model repeats the same call with the same result and prompts a new approach or stops the turn.

### Git and code review
- **Undo a turn:** Every turn gets a git checkpoint.
- **Accept or reject:** Go through changes file by file, or piece by piece.
- **AI code review:** A read-only review of a branch, pull request or turn checked against what you asked for, with PR comments and an optional fix-and-re-review loop.
- **Always push:** Pull before each turn, then commit and push to a work branch, never to `main`.
- **Worktree chats:** Give a chat its own branch and folder, with automatic `.env` and `.worktreeinclude` file copying. Setup commands in `.localcode/worktree.json` run there once you trust them.
- **File tracking:** Chats sharing a folder don't commit each other's work.
- **GitHub tools:** Sign in, pick a repo and branch, and open pull requests.

### Games, apps and testing
- **Godot:** One-click setup lets agents create scenes, run the project and read its errors.
- **Godot visual check:** Capture a short frame sequence from your running game so an agent can spot flicker, lighting or animation bugs.
- **Blender:** One-click setup lets agents work in your open Blender.
- **Docs and starter skills:** One-click Context7 documentation MCP and a curated set of starter skills.
- **Shell output compression:** Optional one-click install of rtk for your CLI agents.
- **Browser testing:** One-click Playwright setup, plus a button that sends an agent to try your running site.
- **Dev servers and preview:** Start your project, watch its logs and preview it in the app.
- **MCP servers:** Add your own or import the ones you set up for Claude, with deferred MCP tool loading (and `ENABLE_TOOL_SEARCH=auto` for Claude Code) plus MCP schema pinning to cut prompt overhead and flag unexpected schema changes.

### Safety
- **Workspace trust:** New folders start untrusted: no Auto-All, job chains, schedules, repository hooks or repository MCP servers until you trust them.
- **Baseline safety rules:** Blocks common destructive commands and access to credential folders for local models, Claude Code and Codex with approval cards. A safety net, not a guarantee.
- **Optional sandbox:** Per-folder bubblewrap (Linux), Docker or Podman sandbox (off by default) covering agent CLIs, local-model commands and file tools, hooks, verification/setup commands, background processes, `/btw` and stdio MCP servers. [What it covers](SECURITY.md#sandbox).

### Keeping track
- **Usage meter:** 5-hour and weekly plan limits with reset times.
- **Tokens and cost:** Counted per turn and per chat. Cost shows when the agent reports it.
- **Live plan:** The agent's checklist updates above the message box.
- **Activity board:** Every running chat in one place, including those waiting for you.
- **Notifications:** A bell in the app and a taskbar alert when an agent needs you.
- **Organised sidebar:** Chats grouped by project. Drag to reorder, with back and forward buttons.

### Your devices and rules
- **Encrypted chat sync:** Move chats between computers through your own GitHub repository.
- **Phone alerts:** Optional notifications through ntfy or Web Push when a chat needs approval, a chain pauses or a turn fails.
- **Phone remote (PWA):** Install AgenticDeck to your phone's home screen over your home network or Tailscale HTTPS (with an in-app HTTPS voice hint). Off until you turn it on.
- **Portable:** One file, with your data saved next to it.
- **Approvals:** Choose how much agents may do alone. Allow or deny commands and paths per folder.
- **Project rulesets & path-scoped rules:** Write your working rules once and sync them into every repo, with path-scoped rules that activate only for matching folders and concise-reply defaults.
- **Custom instructions:** System prompt presets for the app, and separate settings for each chat.

</details>

## Quick start

### Windows
1. Download `AgenticDeck-win-x64.exe` and put it in **its own folder** (e.g. `C:\Tools\AgenticDeck\`).
2. Run it. Your data is stored in `local_code_data\` next to the exe.
3. **SmartScreen** will show *"Windows protected your PC"* while we wait on **SignPath Foundation** approval for free open-source code signing: click **More info → Run anyway**. Every release is scanned on VirusTotal (links in the [latest release notes](https://github.com/agenticdeck/agenticdeck/releases/latest)) and you can [verify the download](#verify-a-download) first.

### Linux / Steam Deck
```bash
chmod +x AgenticDeck-x86_64.AppImage
./AgenticDeck-x86_64.AppImage
```
Your data is stored in `local_code_data/` next to the AppImage.

**Steam Deck, Gaming Mode:**
1. In Desktop Mode, put the AppImage in the folder where you want to keep it and make it executable (right-click → **Properties → Permissions → Is executable**).
2. Right-click it and choose **Add to Steam**.
3. Go back to Gaming Mode and start AgenticDeck from your library, under **Non-Steam**. Open the keyboard with **STEAM + X**.

**Measured on a Steam Deck:** ~330 MiB idle, Qwen3.5 4B at 18–20 tok/s on Vulkan in ~4.8 GiB total RAM, and Gaming Mode supported from 0.13.5.

<details>
<summary>Steam Deck real-world notes &amp; benchmarks (27 December 2026)</summary>

Measured on 27 December 2026: AgenticDeck 0.12.2 on a Steam Deck (AMD Custom APU 0932), SteamOS 3.9.10 (build 20261217.1), Desktop Mode, with other programs running.

- **App memory, idle:** 326–342 MiB (PSS, two starts), with an empty data folder and no model loaded.
- **Voice input:** the Base voice model (quantized, 60 MB download) on the CPU transcribed a 10-second clip of synthetic English speech in 2.5–3.2 seconds (six runs, model already loaded), with a few small word errors. The whisper.cpp server used 163–165 MiB (RSS). Timed by sending the clip straight to that server, not through the mic button.
- **1280×800:** the start screen and Settings (Agents, Local models) had no horizontal scrolling in a simulated 1280×800 window.
- **Chat model:** Qwen3.5 4B, Q4_K_M, 16,384-token context, on llama.cpp b13735 (Vulkan) with a web browser open: it read a prompt of about 2,300 tokens at 146–195 tok/s and wrote 256 tokens at 18–20 tok/s (three runs). Right afterwards the app and llama.cpp together used about 4.8 GiB: 944 MiB of process memory (PSS) plus 3.9 GiB of GPU memory, which on the Deck comes out of the same RAM; another 82 MiB was in swap. The 9B model did not fit: loading it ran the Deck out of memory. AgenticDeck 0.12.2 picks a much larger context by default, which can use up all memory on a Steam Deck: with that version, set Context length to 16,384 before you load a model. Later versions fit it to the free memory.
- **Gaming Mode (as a Non-Steam Game):** works from 0.13.5 on, including the on-screen keyboard, local models, and your GitHub and Antigravity logins. In 0.13.4, GitHub and Antigravity work only in Desktop Mode. If you gave your KDE wallet a password, those two logins stay locked in Gaming Mode (nothing is lost): use them in Desktop Mode. The speeds above were measured in Desktop Mode, not in Gaming Mode.

<img src="docs/assets/steam-deck-local-models.png" alt="Settings, Local models, on a Steam Deck: the built-in llama.cpp engine detects the AMD integrated GPU and recommends Vulkan" width="640">

AgenticDeck 0.12.2 on a Steam Deck in Desktop Mode, in a simulated 1280×800 window with an empty data folder.

</details>

**If it says `libfuse.so.2` is missing** or that AppImages need FUSE, start it without FUSE:
```bash
./AgenticDeck-x86_64.AppImage --appimage-extract-and-run
```
This unpacks the app to a temporary folder on every start, so it starts more slowly. Your data stays next to the AppImage. Installing your distribution's FUSE 2 package (often `libfuse2`, `libfuse2t64` or `fuse2`) avoids it.

**To get an app menu entry**, you can use [Gear Lever](https://flathub.org/apps/it.mijorus.gearlever), a separate app for managing AppImages. By default it moves the AppImage to `~/AppImages`, and AgenticDeck looks for its data next to the AppImage. So add it to Gear Lever before the first start, or close AgenticDeck and move `local_code_data/` to the same folder.

### Phone remote over Tailscale
On your home network, turn on **Settings → Phone & remote** and scan the code. To reach your PC from elsewhere, over HTTPS, you can put [Tailscale Serve](https://tailscale.com/kb/1312/serve) in front of it:

1. Install Tailscale on the PC and the phone, and turn on MagicDNS and HTTPS certificates for your tailnet. The certificate puts your PC's name in public certificate logs.
2. Turn on the phone remote, then run this on the PC, with the port shown in Settings:
   ```bash
   tailscale serve --bg 4112
   ```
3. Create a pairing code. On the phone, type the `https://…ts.net` address that Tailscale printed, followed by `/pair`, and enter the code. The QR code won't work here because it holds the home network address. A phone you already paired at home needs to be paired again for this address.

`tailscale serve --https=443 off` stops it. Don't use Tailscale Funnel, which would put the pairing page on the public internet. The phone remote also stays reachable on your local network while it is on.

## Build from source

You need git, Node.js 22 or newer and pnpm 9 or newer.

```bash
git clone https://github.com/agenticdeck/agenticdeck.git
cd agenticdeck
pnpm install
pnpm pack:desktop:linux   # Linux: releases/AgenticDeck-x86_64.AppImage
pnpm pack:desktop:win     # Windows: releases/AgenticDeck-win-x64.exe
```

Build each file on its own operating system. To work on the code, `pnpm dev` starts the daemon and the web interface; run `pnpm build`, then `pnpm typecheck` and `pnpm test` to check it. One-click GitHub sign-in in your own build needs a GitHub OAuth client ID, in the `LOCAL_CODE_GITHUB_CLIENT_ID` variable at build time or in Settings.

## Verify a download

Each release has `SHA256SUMS.txt`. With both files in the same folder:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing    # Linux / Steam Deck
```

```powershell
Get-FileHash .\AgenticDeck-win-x64.exe -Algorithm SHA256    # Windows: compare with SHA256SUMS.txt
```

Releases built by this repository's release workflow also carry signed build provenance, which ties each file to the workflow run that built it. With the [GitHub CLI](https://cli.github.com):

```bash
gh attestation verify AgenticDeck-x86_64.AppImage --repo agenticdeck/agenticdeck
```

The [notes of the latest release](https://github.com/agenticdeck/agenticdeck/releases/latest) link to the VirusTotal scan of each file, usually within an hour of the release. The code at the end of each link is the file's SHA-256, so you can compare it with `SHA256SUMS.txt`. If a version has no links, scan your download on [VirusTotal](https://www.virustotal.com/) yourself.

## FAQ

**Is this just a wrapper around Claude Code?**
For a single chat with Claude Code, yes—AgenticDeck runs the official `claude` CLI (and `codex` or `agy` for the others) using your own login and plan. The difference is everything around the chat: queuing ordered or parallel worktree job chains, forecasting quota run-out on the Dashboard, handing work over between cloud CLIs and native local models, running an optional test gate before merge, and opening a Pull Request when the chain finishes.

**Is AgenticDeck open source?**
Yes, under AGPL-3.0-or-later. You can use, study, change and share it. If you distribute a modified version, or let others use it over a network, you must offer them its source under the same license. Forks need [another name and logo](TRADEMARKS.md).

**Does using AgenticDeck put my code under the AGPL?**
No. The license covers AgenticDeck itself, not the projects you work on with it or what the agents write for you. It would only matter if you copied parts of AgenticDeck's own source into your project.

**Can the license be taken back later?**
Not for a version that is already published: the AGPL rights you have for it are irrevocable as long as you follow the license. A future version could come under other terms, but every published one stays AGPL and can be forked.

**Why is there only one commit per release, and why are code pull requests closed?**
Development happens in a private repository. Each release is exported here as one commit, with the full source it is built from. That commit replaces all the files, so a pull request merged here would be lost with the next release. You can read, build and fork every version, but you can't follow the work between releases. Bug reports and ideas are welcome in [Issues](https://github.com/agenticdeck/agenticdeck/issues), and [CHANGELOG.md](CHANGELOG.md) says what changed.

**Why does Windows warn about the app?**
The Windows build isn't code-signed yet while we wait on **SignPath Foundation** approval for free open-source code signing, so SmartScreen doesn't recognise it and shows *"Windows protected your PC"*. Click **More info → Run anyway** to run it. Every release is scanned on VirusTotal (with scan links in the [latest release notes](https://github.com/agenticdeck/agenticdeck/releases/latest)) and carries SHA-256 checksums plus, from 0.13.3 on, signed build provenance showing that GitHub built it from the public source ([how to verify](#verify-a-download)). If that still isn't enough for you, read the source and [build it yourself](#build-from-source).

**Who is behind AgenticDeck?**
One independent developer who prefers to stay anonymous. There is no company or investor behind it. Releases are published by a bot account, so no personal name appears on them. You don't have to take an anonymous developer's word for it: the source is public, the downloads are built from it on GitHub, and you can [try the app offline](#faq) without any account first. Questions and bugs go to [Issues](https://github.com/agenticdeck/agenticdeck/issues), security problems to [private reporting](SECURITY.md).

**Why an AppImage and not a Flatpak?**
AgenticDeck is one portable file that keeps its data next to itself. It runs your own git, shell commands and agent CLIs and the engines it downloads directly on your system. A Flatpak is sandboxed and would have to reach outside the sandbox for all of that. There is no Flatpak build.

**Is there a macOS version?**
No. Releases and build settings cover Windows and Linux only. Some of the code handles macOS, but it isn't built or tested there, and voice input is unavailable on macOS.

**How does it use Claude Code, Codex and Antigravity?**
It runs the official CLI installed on your computer (`claude`, `codex`, `agy`) as a separate program. If one is missing, it can run the vendor's official installer after you click **Install**. You sign in through the CLI's own login, with your own account, and the vendor's terms and usage limits apply. AgenticDeck doesn't get around those limits: when one is reached, a job chain waits for the reset or continues with another agent you chose. It is not affiliated with Anthropic, OpenAI or Google.

**What happens with my Claude Code, Codex and Antigravity logins?**
They stay with the CLIs. AgenticDeck starts the CLI's own login command, shows its sign-in link and passes on the code if you have to paste one. It doesn't copy or store the login. To see whether you are signed in, it asks the CLI. Only for older Claude Code versions without `claude auth status` does it open `~/.claude/.credentials.json`, to check whether a login is there. The content isn't kept, shown or sent. The code is in [`packages/core/src/providers`](packages/core/src/providers) (`claude-code-runner.ts`, `cli-auth-manager.ts`). GitHub works differently: AgenticDeck can use the login of the `gh` CLI. [Details](SECURITY.md#saved-tokens)

**Can agents run commands without asking me?**
Yes, if you let them. New chats start in **Ask**, or copy the mode of the chat you have open. Job chains and schedules start in **Auto-Edit**, which edits files and, with local models, Claude Code and Codex, asks before running commands. For unattended runs you can turn on **Allow autonomous Auto-All** for a trusted folder: it turns off the CLIs' own permission checks. [What each mode does](SECURITY.md#approval-modes)

**Is there telemetry?**
No. There are no analytics and no AgenticDeck server. Most network traffic comes from what you use: model APIs, agent CLIs, Hugging Face, GitHub and MCP servers. On its own, the app loads its fonts from Google Fonts and checks daily for new agent CLI versions (you can switch that check off), among a few others. [All automatic connections](SECURITY.md#no-telemetry-local-storage)

**Can I try it offline, without any account?**
Yes, with a local model. You need the internet once to get the engine and a model:
1. Open **Settings → Local models**, install the engine and download a model, or add a folder with GGUF files you already have.
2. Disconnect from the network.
3. Open a project folder and start a chat with that local model.

The agent can still run commands that need the network, such as `npm install`. Those will fail while you are offline.

**How can I see what it connects to?**
Watch it while you use it:
- **Linux:** `sudo ss -tunp` lists open connections with the program behind each. It misses short ones, so use a firewall such as OpenSnitch or a capture with Wireshark for a full picture.
- **Windows:** Resource Monitor → Network → TCP Connections.

Look for AgenticDeck and for the programs it starts, such as `llama-server`, `claude`, `codex`, `agy`, `git` and MCP servers. Connections to `127.0.0.1` stay on your computer.

**What do I need for the cloud agents?**
Claude Code, Codex and Antigravity each need their own CLI and your own account. Local models need neither.

**Does voice input work everywhere?**
It works in the desktop app on Windows and Linux. On Linux and the Steam Deck it runs on the CPU, so start with a small voice model. Phone browsers block the microphone over the phone remote's plain HTTP connection.

**Where is my data stored?**
Locally: in `local_code_data/` next to the portable exe or AppImage (or in `~/.local_code` if that folder is not used). Chats live in a local SQLite database.

**Why are some folders called `local_code_data`, `.local_code` or `localcode-chats`?**
They come from the project's former name and are kept for compatibility with existing installs and synced chats.

## Architecture

| Package | Role |
|---|---|
| `core` | Agents, providers, git (checkpoints, worktrees), chat sync crypto |
| `daemon` | Local **Hono** HTTP server + **WebSocket** events + **SQLite** storage, bound to 127.0.0.1 |
| `web` | React + Vite user interface served by the daemon |
| `desktop` | Electron shell that starts the daemon and opens the UI |
| `cli` | Headless `local_code run-chain` (for CI/containers) and secondary terminal access to the local daemon |

## Project
- [LICENSE](LICENSE): GNU Affero General Public License v3.0 or later.
- [SECURITY.md](SECURITY.md): how data is protected and how to report a vulnerability.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.
- [CONTRIBUTING.md](CONTRIBUTING.md): issues are welcome; code pull requests aren't accepted yet.
- [TRADEMARKS.md](TRADEMARKS.md): the AgenticDeck name and logo.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): licenses of dependencies and downloaded tools.
