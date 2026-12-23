<div align="center">

# AgenticDeck

### Local-first agentic coding studio

[![Latest release](https://img.shields.io/github/v/release/agenticdeck/agenticdeck?label=latest%20release)](https://github.com/agenticdeck/agenticdeck/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux-blue)
![License](https://img.shields.io/badge/license-closed--source%20freeware-lightgrey)

<a href="https://github.com/agenticdeck/agenticdeck/releases/latest/download/AgenticDeck-win-x64.exe"><img src="https://img.shields.io/badge/Download%20for-Windows-0078D6?style=for-the-badge&logo=windows" alt="Download for Windows" height="48"></a>
&nbsp;
<a href="https://github.com/agenticdeck/agenticdeck/releases/latest/download/AgenticDeck-x86_64.AppImage"><img src="https://img.shields.io/badge/Download%20for-Linux%20%26%20Steam%20Deck-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Download for Linux &amp; Steam Deck" height="48"></a>

**[Visit the landing page →](https://agenticdeck.github.io/agenticdeck/)**

<img src="docs/assets/hero.png" alt="AgenticDeck screenshot" width="900">

</div>

---

## Why AgenticDeck?

### 1. All Agents, One Workspace
- Built-in **llama.cpp** runtime with CUDA, Vulkan or CPU backends.
- Download models from **Hugging Face** and reuse your existing **LM Studio** model folders.
- Connect **LM Studio**, **Ollama**, **OpenRouter**, **vLLM** or any OpenAI-compatible server.
- Drive **Claude Code** and **Antigravity** from the same chat UI.
- **Agent Handover**: switch agents mid-chat; the new agent picks up the conversation together with the git state.

### 2. Unattended Workflows
- **Job Chains** run a list of jobs one after another, each in its own chat.
- When a cloud agent hits its 5-hour or weekly quota limit, the chain pauses and resumes automatically when the window resets.

### 3. Git Safety Net & Parallel Work
- A git **checkpoint on every turn**, with one-click **Undo turn**.
- Per-hunk **Change Review** before you keep a change.
- **Isolated worktrees** for parallel chats, with **conflict detection** between parallel turns.
- **Always Push** to a `work` branch — never to `main`.
- Encrypted **Chat Sync** between your computers through your own git repository.

### 4. Portable & Real-World Ready
- **Portable exe** — no installer.
- **LAN Phone Remote** with QR pairing.
- Local voice input through **whisper.cpp**.
- One-click **Godot MCP** and **Blender MCP** setup.

## Architecture

| Package | Role |
|---|---|
| `core` | Agents, providers, git (checkpoints, worktrees), Chat Sync crypto |
| `daemon` | Local **Hono** HTTP server + **WebSocket** events + **SQLite** storage, bound to 127.0.0.1 |
| `web` | React + Vite user interface served by the daemon |
| `desktop` | Electron shell that starts the daemon and opens the UI |
| `cli` | Command-line access to the same local daemon |

## Quick Start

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

**Where is my data stored?**
Locally: in `local_code_data/` next to the portable exe or AppImage (or in `~/.local_code` if that folder is not used). Chats live in a local SQLite database.

**Why are some folders called `local_code_data`, `.local_code` or `localcode-chats`?**
They come from the project's former name and are kept for compatibility with existing installs and synced chats.

## Security & License
- [SECURITY.md](SECURITY.md) — how data is protected and how to report a vulnerability.
- [LICENSE.md](LICENSE.md) — freeware license for the binaries.
