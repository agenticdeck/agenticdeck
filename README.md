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

**Switch coding agents without starting the chat over.** AgenticDeck runs local models, Claude Code, Antigravity, Codex and Gemini CLI in one desktop app. When one agent gets stuck or hits its limit, another picks up the same chat.

## What it does

### One chat, any agent
- Hand a chat over mid-task. The new agent gets the conversation, the branch, the changed files, a diff summary and recent commits.
- If a turn fails, for example at a usage limit, **Continue with …** offers the other agents.
- Cloud agents run through their own CLIs, with your own accounts.

### Job chains
- Run a list of prompts in order, each in its own new chat with its own agent, model and effort.
- At a usage limit, the chain waits and resumes when the window resets, or lets another agent continue.
- If a job is blocked, fails or can't push, the chain pauses and tells you why.
- **Run as chain** turns an agent's reply with a list of jobs into a chain. AgenticDeck has to stay open while it runs.

### Usage meter
- See your Claude Code, Antigravity and Codex plan usage, with reset times. Gemini CLI doesn't report plan usage.
- Every chat counts its tokens, and its cost when the agent reports one.

### Local models, engine included
- AgenticDeck downloads and runs **llama.cpp** for you, with CUDA, Vulkan or the CPU alone.
- Download GGUF models from **Hugging Face** in the app. Models you already have in **LM Studio** show up too.
- Or connect LM Studio, Ollama, vLLM, OpenRouter or any OpenAI-compatible endpoint.

### Several computers, and your phone
- **Always push** brings in the newest commits before each turn, then commits and pushes the changes to a work branch, never to `main`.
- **Encrypted chat sync** carries your chats between computers through your own GitHub repository.
- **Phone remote** opens AgenticDeck in your phone's browser over your home network, with no cloud relay. Pair with a QR code; it is off by default.

### Set up once, for every agent
- **Blender and Godot:** one click installs the MCP server and registers it with AgenticDeck and your CLIs.
- **Voice input:** whisper.cpp turns speech into text on your computer. It works in the desktop app, not over the phone remote.
- **Project rulesets:** write your working rules once and sync them into each repo's `AGENTS.md`.

### Also in the app
- **Undo and review:** a git checkpoint for each turn, with undo and per-change accept or reject.
- **Parallel chats:** give a chat its own branch in a separate git worktree.
- **Code review:** a read-only review of a branch, pull request or turn.
- **Browser testing:** one-click Playwright setup, and a button to test your running dev server.
- **Schedules:** start prompts or job chains at set times while the app is open.
- **For local models:** code diagnostics, search by meaning, subagents, skills and hooks.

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
AgenticDeck is young and changing fast. For now it is published as closed-source freeware; the binaries are built by CI from the private repository and published with checksums.

**Is there telemetry?**
No. AgenticDeck sends nothing to us. Network traffic only goes to the providers, CLIs and services you connect yourself (model APIs, Hugging Face, GitHub, etc.).

**Which Gemini accounts work?**
Gemini CLI needs an API key or a Code Assist Standard or Enterprise licence. With a free, AI Pro or AI Ultra account, use Antigravity.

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
