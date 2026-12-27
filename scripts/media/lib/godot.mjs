/** A real Godot 4 for scenes: finds an installed one and puts an isolated `godot` command in the run folder. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CACHE_DIR } from './env.mjs';

const FLATPAK_ID = 'org.godotengine.Godot';
const BINARY = /^(godot4?|Godot_v4[\w.-]*linux[\w.]*x86_64|godot\.linux[\w.]*)$/i;

const binariesIn = (dir) => {
  try {
    return fs.readdirSync(dir).filter((name) => BINARY.test(name)).sort().reverse().map((name) => path.join(dir, name));
  } catch {
    return [];
  }
};

const isGodot4 = (file) => {
  try {
    return execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] }).startsWith('4.');
  } catch {
    return false;
  }
};

/** GODOT_PATH, Steam, Flatpak, PATH, then a download kept in the rig's cache. */
export function findGodot(env = process.env, home = os.homedir()) {
  const steam = path.join(home, '.local/share/Steam/steamapps/common/Godot Engine');
  const native = [env.GODOT_PATH, ...binariesIn(steam)].find((f) => f && isGodot4(f));
  if (native) return { kind: 'binary', file: native };
  try {
    const info = execFileSync('flatpak', ['info', FLATPAK_ID], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (/Version:\s*4\./.test(info)) return { kind: 'flatpak' };
  } catch {
    // No Flatpak, or Godot isn't installed with it
  }
  const downloads = path.join(CACHE_DIR, 'godot');
  const cached = fs.existsSync(downloads) ? fs.readdirSync(downloads).flatMap((d) => binariesIn(path.join(downloads, d))) : [];
  const other = [...(env.PATH ?? '').split(':').filter(Boolean).flatMap(binariesIn), ...cached].find(isGodot4);
  if (other) return { kind: 'binary', file: other };
  throw new Error('Godot 4 not found. Set GODOT_PATH, or unpack an official Linux build into ~/.cache/agenticdeck-media/godot/<version>/.');
}

const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

/**
 * Writes `godot` into the run's bin folder. Its config, data and cache stay in the run folder; the only things
 * taken from the caller are the display variables, since Godot renders nothing without a display.
 */
export function installGodot(run, godot = findGodot(), env = process.env) {
  const home = path.join(run.root, 'godot-home');
  const dirs = { XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_CACHE_HOME: 'cache' };
  const xdg = Object.entries(dirs).map(([key, dir]) => `${key}=${quote(path.join(home, dir))}`);
  const display = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']
    .filter((key) => env[key])
    .map((key) => `${key}=${quote(env[key])}`);
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw new Error('Godot needs a display to render: DISPLAY and WAYLAND_DISPLAY are unset.');

  let command;
  if (godot.kind === 'flatpak') {
    // The sandbox sees only the run folder and has no network
    const inside = `export ${xdg.join(' ')}; exec /app/bin/godot-bin "$@"`;
    const userDir = env.FLATPAK_USER_DIR ?? path.join(os.homedir(), '.local/share/flatpak');
    command = [
      'env', `HOME=${quote(home)}`, `FLATPAK_USER_DIR=${quote(userDir)}`, ...display,
      'timeout 50 flatpak run --die-with-parent --nofilesystem=host --unshare=network',
      `--filesystem=${quote(run.root)} --command=sh ${FLATPAK_ID} -c ${quote(inside)} godot "$@"`,
    ].join(' ');
  } else {
    command = ['env', `HOME=${quote(home)}`, ...xdg, ...display, 'timeout 50', quote(godot.file), '"$@"'].join(' ');
  }
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(run.bin, 'godot');
  fs.writeFileSync(file, `#!/bin/sh\nexec ${command}\n`, { mode: 0o755 });
  return file;
}
