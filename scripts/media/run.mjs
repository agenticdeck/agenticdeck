#!/usr/bin/env node
/** Media rig: `node scripts/media/run.mjs <scene>`. See scripts/media/README.md. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CACHE_DIR, RIG_DIR } from './lib/env.mjs';
import { withFlock } from './lib/lock.mjs';
import { runScene } from './lib/run-scene.mjs';
import { setup } from './lib/setup.mjs';

const SCENES = path.join(RIG_DIR, 'scenes');
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const name = args.find((a) => !a.startsWith('--'));
const names = fs.readdirSync(SCENES).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).sort();

async function main() {
  if (process.platform !== 'linux') throw new Error('The media rig runs on Linux only (flock, /proc).');
  if (flags.has('--setup')) return setup();
  if (!name || !names.includes(name)) {
    console.log(`Usage: node scripts/media/run.mjs <scene> [--keep] [--no-wait]\n       node scripts/media/run.mjs --setup\nScenes: ${names.join(', ')}`);
    process.exitCode = name ? 1 : 0;
    return;
  }
  if (!flags.has('--locked')) {
    const command = [process.execPath, fileURLToPath(import.meta.url), ...args, '--locked'];
    process.exitCode = await withFlock(path.join(CACHE_DIR, 'record.lock'), command, { waitSeconds: flags.has('--no-wait') ? 0 : 900 });
    return;
  }
  const { default: scene } = await import(pathToFileURL(path.join(SCENES, `${name}.mjs`)).href);
  const started = Date.now();
  console.log(`Scene "${name}"`);
  const outputs = await runScene(name, scene, { keep: flags.has('--keep') });
  for (const o of outputs) {
    const video = o.codec ? `, ${o.duration.toFixed(1)} s, ${o.codec} ${o.pixFmt}, ${o.frames} frames` : '';
    console.log(`  ${o.path} (${o.width}×${o.height}${video})`);
  }
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s. No rig process left.`);
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exitCode = 1;
});
