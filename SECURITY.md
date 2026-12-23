# Security

This document describes how AgenticDeck – local-first agentic coding studio protects your data. Every point below is checked against the application source.

## Zero telemetry, local storage
- AgenticDeck has no telemetry and no analytics. It only talks to the providers, CLIs and services you connect yourself.
- Chats and settings are stored locally in a SQLite database (`state.db`) inside the data folder: `local_code_data/` next to the portable exe/AppImage, or `~/.local_code`.

## Stored credentials
- Tokens (e.g. GitHub) are kept in `credentials.enc.json`, encrypted with **AES-256-GCM** (random 12-byte IV per write, authentication tag checked on read).
- The 256-bit key is generated randomly on first use and stored as a separate file in the data folder (written with `0600` permissions where the OS supports it). Protect the data folder as you would a password store.

## Encrypted Chat Sync
- Chat Sync encrypts every chat file and the manifest with **AES-256-GCM**; the key is derived from your passphrase with **scrypt** (default N = 2^15).
- File layout: magic `LCS1`, format version, scrypt parameters, 16-byte salt, 12-byte nonce, ciphertext of the gzipped data, 16-byte auth tag. The header is authenticated as GCM additional data, so tampering makes decryption fail.
- Encrypted files are written to the `localcode-chats` branch of your own repository using git plumbing (`hash-object`, `commit-tree`), without touching your working tree or other branches. Your passphrase never leaves your computer.

## Daemon origin protection
- The local daemon listens on `127.0.0.1` only.
- HTTP and WebSocket requests pass `isAllowedOrigin`: requests with no Origin (CLI, Electron), the daemon's own origin and localhost origins are accepted; browser requests from any other website are rejected, so a web page cannot drive the daemon.

## LAN Phone Remote
- Off by default. When enabled, a separate LAN listener is opened and **every request needs a paired device**; the local 127.0.0.1 listener never goes through it.
- Pairing codes are random, valid for **10 minutes**, **single use**, compared in constant time, and discarded after **5 wrong attempts**.
- A successful pairing gives the device a random 256-bit token; only its SHA-256 hash is stored. Paired devices can be revoked from the PC.

## Electron permission limits
- `restrictPermissions` replaces Electron's allow-all default: only the microphone (voice input, audio only — no camera or screen capture) and clipboard writes are allowed, and only for the app's own origin. Every other permission and origin is denied.

## Verifying downloads
Release binaries are **CI-built** by GitHub Actions from a version tag, and each release includes `SHA256SUMS.txt`.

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

## Reporting a vulnerability
Please **do not open a public issue** for security problems. Use GitHub's private reporting instead: **Security → Report a vulnerability** on this repository (<https://github.com/agenticdeck/agenticdeck/security/advisories/new>). Include the AgenticDeck version, your OS and steps to reproduce. We aim to reply within 7 days.
