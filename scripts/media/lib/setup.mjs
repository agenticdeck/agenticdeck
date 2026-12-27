/** Installs Playwright and its Chromium in the cache folder, outside the repo's dependencies. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CACHE_DIR } from './env.mjs';

const PLAYWRIGHT_VERSION = '1.66.1';

export function setup() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const manifest = path.join(CACHE_DIR, 'package.json');
  if (!fs.existsSync(manifest)) fs.writeFileSync(manifest, '{ "name": "agenticdeck-media-tools", "private": true }\n');
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
    PLAYWRIGHT_BROWSERS_PATH: path.join(CACHE_DIR, 'browsers'),
  };
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: CACHE_DIR, env, stdio: 'inherit' });
  run('npm', ['install', `playwright@${PLAYWRIGHT_VERSION}`, '--no-fund', '--no-audit']);
  run('npx', ['playwright', 'install', 'chromium']);
  for (const tool of ['ffmpeg', 'ffprobe', 'flock', 'git']) {
    try {
      execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' });
    } catch {
      console.warn(`Missing system tool: ${tool}`);
    }
  }
  console.log(`Ready: ${CACHE_DIR}`);
}
