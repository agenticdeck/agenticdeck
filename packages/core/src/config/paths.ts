import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

let cachedIsSea: boolean | null = null;

/**
 * Returns true when running inside a Node.js Single Executable Application (SEA)
 * such as the portable `AgenticDeck.exe` binary.
 */
export function isSingleExecutable(): boolean {
  if (cachedIsSea !== null) return cachedIsSea;
  try {
    const req = typeof require === 'function' ? require : createRequire(import.meta.url);
    const sea = req('node:sea') as { isSea?: () => boolean };
    cachedIsSea = Boolean(sea?.isSea?.());
  } catch {
    cachedIsSea = false;
  }
  return cachedIsSea;
}

export function isPortableMode(): boolean {
  return (
    process.env.LOCAL_CODE_PORTABLE === '1' ||
    Boolean(process.env.PORTABLE_EXECUTABLE_DIR) ||
    Boolean(process.env.APPIMAGE) ||
    isSingleExecutable()
  );
}

/**
 * Resolves the data directory for SQLite state, encrypted GitHub credentials,
 * and isolated git worktrees.
 *
 * Precedence:
 *  1. `LOCAL_CODE_HOME` env var
 *  2. `<executable-or-AppImage-dir>/local_code_data` when running in portable / `.exe` / `.AppImage` mode
 *     (falls back to `~/.local_code` if that directory is read-only)
 *  3. `~/.local_code`
 */
export function getLocalCodeHome(): string {
  if (process.env.LOCAL_CODE_HOME?.trim()) {
    return path.resolve(process.env.LOCAL_CODE_HOME.trim());
  }

  if (isPortableMode()) {
    const exeDir =
      process.env.PORTABLE_EXECUTABLE_DIR?.trim() ||
      path.dirname(process.env.APPIMAGE?.trim() || process.execPath);
    const portableDir = path.join(exeDir, 'local_code_data');
    try {
      fs.mkdirSync(portableDir, { recursive: true });
      fs.accessSync(portableDir, fs.constants.W_OK);
      return portableDir;
    } catch {
      // Read-only location (e.g. Program Files): fall back safely to user home
    }
  }

  return path.join(os.homedir(), '.local_code');
}
