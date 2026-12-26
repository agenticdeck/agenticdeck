<div align="center">

<img src="docs/assets/logo.png" alt="" width="72">

# AgenticDeck

### Local-first agentic coding studio

[![Latest release](https://img.shields.io/github/v/release/agenticdeck/agenticdeck?label=latest%20release)](https://github.com/agenticdeck/agenticdeck/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux-blue)
![License](https://img.shields.io/badge/license-closed--source%20freeware-lightgrey)

<a href="https://github.com/agenticdeck/agenticdeck/releases/latest/download/AgenticDeck-win-x64.exe"><img src="https://img.shields.io/badge/Download%20for-Windows-0078D6?style=for-the-badge&logo=windows" alt="Download for Windows" height="48"></a>
&nbsp;
<a href="https://github.com/agenticdeck/agenticdeck/releases/latest/download/AgenticDeck-x86_64.AppImage"><img src="https://img.shields.io/badge/Download%20for-Linux%20%26%20Steam%20Deck-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Download for Linux &amp; Steam Deck" height="48"></a>

**[Visit the landing page →](https://agenticdeck.github.io/agenticdeck/)**

<img src="docs/assets/hero.png" alt="Illustration: a chat is handed over from a local model to Claude Code, with the conversation, branch and changed files" width="900">

</div>

---

**Agentic development with efficiency in one app, for Linux and Windows.** AgenticDeck puts local models, Claude Code, Codex and Antigravity in one desktop app—tested on the Steam Deck. Build what you want, and when one agent hits its limit, another carries on in the same chat. It downloads local models for you and runs them natively, with no third-party app required.

> See it in action: [videos and screenshots on the landing page](https://agenticdeck.github.io/agenticdeck/).

## Why AgenticDeck

- **Local models, ready out of the box.** Pick a model and go—AgenticDeck downloads both the local model and the llama.cpp engine for you and runs them natively, with no third-party app required.
- **One chat, zero lock-in.** Hand a chat over mid-task with the conversation, branch, changed files and recent commits—or click **Continue in terminal** to drop back into the native CLI anytime.
- **Work that outlasts usage limits.** Job chains run prompts in parallel git worktrees and merge them back. At a usage limit, they wait for the reset or let another agent take over.
- **Tested on Steam Deck & Linux.** Portable single-file AppImage that never touches immutable SteamOS system files, with offline whisper.cpp voice input and one-click Godot, Blender and Playwright setups.
- **PC, Deck and phone.** Encrypted chat sync goes through your own GitHub repository, and your phone connects over your home network with no cloud relay.
- **Local-first, zero telemetry.** Local SQLite database, AES-256-GCM encrypted tokens, `127.0.0.1`-only daemon and no AgenticDeck account.

## Everything in AgenticDeck

### Agents and chats
- **Four kinds of agent:** Local models, Claude Code, Codex and Antigravity, with a model picker for each.
- **Agent handover:** Switch agents mid-chat, or write a handover prompt you can edit first.
- **Import CLI history:** Find your existing Claude Code, Codex and Antigravity sessions and carry them on as chats.
- **Continue in terminal:** Open a cloud agent's chat in its own CLI, then bring the new messages back.
- **Clear failures:** A failed turn says what went wrong and offers Retry.
- **Sign-in and CLI updates:** Sign in to the CLIs from the app and hear about new versions. You decide when to update.
- **Side questions:** `/btw` asks something without disturbing the main task.
- **Plan first:** Keep a chat read-only while the agent asks clarifying questions and proposes a plan, then approve it to start building.

### Automation
- **Job chains:** Run a list of prompts, each in a new chat with its own agent, model and effort.
- **Parallel jobs:** Independent jobs run side by side in separate git worktrees and merge back.
- **Usage-limit handling:** Wait for the reset, or let up to three backup agents take over in your order.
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
- **Built-in engine:** Downloads local models and runs llama.cpp natively on CUDA, Vulkan or the CPU—no third-party app required.
- **Model downloads:** Get GGUF models from Hugging Face, or use the ones LM Studio already has.
- **Models bigger than your VRAM:** Mixture-of-Experts models can keep their busiest parts on the GPU and the rest in RAM: automatic with CUDA, optional with Vulkan.
- **Fit hints:** See which models fit in your GPU, which will lean on RAM and which will be slow, before you load them.
- **Speculative decoding:** Optional per model, with no separate draft model. Compare the speeds on your own machine and apply the fastest.
- **Measured speed:** Each reply shows how fast the model read and wrote, in tokens per second.
- **Other servers:** LM Studio, Ollama, vLLM, OpenRouter or any OpenAI-compatible endpoint.
- **Repo map:** A compact outline of your project, so small models search less.
- **Search by meaning:** An optional index finds code by what it does.
- **Code diagnostics:** Errors from your language server go back to the model after each edit.
- **Subagents, skills and hooks:** Delegate a task, load skills and run hook scripts you trust.
- **Repeat-loop guard:** Detects when a local model repeats the same call with the same result and prompts a new approach or stops the turn.

### Git and code review
- **Undo a turn:** Every turn gets a git checkpoint.
- **Accept or reject:** Go through changes file by file, or piece by piece.
- **AI code review:** A read-only review of a branch, pull request or turn checked against what you asked for, with PR comments and an optional fix-and-re-review loop.
- **Always push:** Pull before each turn, then commit and push to a work branch, never to `main`.
- **Worktree chats:** Give a chat its own branch and folder.
- **File tracking:** Chats sharing a folder don't commit each other's work.
- **GitHub tools:** Sign in, pick a repo and branch, and open pull requests.

### Games, apps and testing
- **Godot:** One-click setup lets agents create scenes, run the project and read its errors.
- **Godot visual check:** Capture a short frame sequence from your running game so an agent can spot flicker, lighting or animation bugs.
- **Blender:** One-click setup lets agents work in your open Blender.
- **Browser testing:** One-click Playwright setup, plus a button that sends an agent to try your running site.
- **Dev servers and preview:** Start your project, watch its logs and preview it in the app.
- **MCP servers:** Add your own, or import the ones you set up for Claude.

### Keeping track
- **Usage meter:** 5-hour and weekly plan limits with reset times.
- **Tokens and cost:** Counted per turn and per chat. Cost shows when the agent reports it.
- **Live plan:** The agent's checklist updates above the message box.
- **Activity board:** Every running chat in one place, including those waiting for you.
- **Notifications:** A bell in the app and a taskbar alert when an agent needs you.
- **Organised sidebar:** Chats grouped by project. Drag to reorder, with back and forward buttons.

### Your devices and rules
- **Encrypted chat sync:** Move chats between computers through your own GitHub repository.
- **Phone remote:** Use the app from your phone on your home network. Off until you turn it on.
- **Portable:** One file, with your data saved next to it.
- **Approvals:** Choose how much agents may do alone. Allow or deny commands and paths per folder.
- **Project rulesets:** Write your working rules once and sync them into every repo.
- **Custom instructions:** System prompt presets for the app, and separate settings for each chat.

## Quick start

### Windows
1. Download `AgenticDeck-win-x64.exe` and put it in **its own folder** (e.g. `C:\Tools\AgenticDeck\`).
2. Run it. Your data is stored in `local_code_data\` next to the exe.
3. **SmartScreen** may warn about an unrecognised app: click **More info → Run anyway**. You can check the file against `SHA256SUMS.txt` first (see [SECURITY.md](SECURITY.md)).

### Linux / Steam Deck
```bash
chmod +x AgenticDeck-x86_64.AppImage
./AgenticDeck-x86_64.AppImage
```
On the Steam Deck, do this in Desktop Mode.

## FAQ

**Why is the source private?**
AgenticDeck is young and changing fast. For now it is published as closed-source freeware, with the intention to make it open source in the future; the binaries are built by CI from the private repository and published with checksums.

**Is there telemetry?**
No. AgenticDeck sends nothing to us. Network traffic only goes to the providers, CLIs and services you connect yourself (model APIs, Hugging Face, GitHub, etc.).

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
| `cli` | Command-line access to the same local daemon |

## Security & License
- [SECURITY.md](SECURITY.md): how data is protected and how to report a vulnerability.
- [LICENSE.md](LICENSE.md): freeware license for the binaries.
