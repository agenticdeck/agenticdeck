import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLocalCodeHome } from './paths.js';

/**
 * Desktop GUI launchers (like Dolphin on Steam Deck Desktop Mode or Windows
 * Explorer) often omit user-level PATH entries from `~/.bashrc` / `~/.profile`
 * (such as `~/.local/bin` where `uvx` and `claude` live).
 *
 * This returns an augmented PATH/env so child processes (`claude`, `uvx`,
 * `blender-mcp`, `node`, `rg`) are reliably discovered inside portable builds.
 */
export function getAugmentedEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const home = os.homedir();
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathKey =
    Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const currentPath = process.env[pathKey] ?? process.env.PATH ?? '';
  const parts = currentPath.split(sep).filter(Boolean);

  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const managedRtkDir = path.join(getLocalCodeHome(), 'tools', 'rtk');

  const extraDirs =
    process.platform === 'win32'
      ? [
          managedRtkDir,
          path.join(home, '.local', 'bin'),
          path.join(localAppData, 'agy', 'bin'),
          path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'),
          path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
          path.join(home, '.cargo', 'bin'),
          path.join(home, 'AppData', 'Roaming', 'npm'),
          path.join(localAppData, 'Programs', 'Python', 'Scripts'),
        ]
      : [
          managedRtkDir,
          path.join(home, '.local', 'bin'),
          path.join(home, '.cargo', 'bin'),
          path.join(home, '.npm-global', 'bin'),
          path.join(home, '.nvm', 'versions', 'node', 'current', 'bin'),
          path.join(home, '.pnpm-global', 'bin'),
          '/home/linuxbrew/.linuxbrew/bin',
          '/usr/local/bin',
          '/usr/bin',
        ];

  const seen = new Set(parts.map((p) => (process.platform === 'win32' ? p.toLowerCase() : p)));
  for (const dir of extraDirs) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (!seen.has(key) && fs.existsSync(dir)) {
      parts.push(dir);
      seen.add(key);
    }
  }

  const mergedPath = parts.join(sep);
  return {
    ...process.env,
    ...(extraEnv ?? {}),
    [pathKey]: mergedPath,
    PATH: mergedPath,
  };
}

export function findBinaryInPath(name: string, env?: NodeJS.ProcessEnv): string | null {
  const targetEnv = env ?? getAugmentedEnv();
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathKey =
    Object.keys(targetEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const dirs = (targetEnv[pathKey] ?? targetEnv.PATH ?? '').split(sep).filter(Boolean);
  const candidates =
    process.platform === 'win32'
      ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`]
      : [name];

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // Keep scanning
      }
    }
  }
  return null;
}
