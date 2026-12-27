# Changelog

What changed for users in each release, written by hand. Releases before 0.13.0 are described on the [releases page](https://github.com/agenticdeck/agenticdeck/releases).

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
