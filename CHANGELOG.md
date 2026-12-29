# Changelog

What changed for users in each release, written by hand. Releases before 0.13.0 are described on the [releases page](https://github.com/agenticdeck/agenticdeck/releases).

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
