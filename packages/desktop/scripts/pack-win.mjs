#!/usr/bin/env node
/**
 * Packs the portable Windows exe.
 *
 * The exe unpacks to a fixed folder (`unpackDirName` in electron-builder.yml) so
 * Windows Firewall recognises the app across builds. `portable-launcher.mjs`
 * changes electron-builder's launcher to reuse that folder between starts and to
 * leave it alone while another copy is running from it.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { patchPortableScript } from './portable-launcher.mjs';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('electron-builder'));
const libRoot = path.dirname(builderRequire.resolve('app-builder-lib/package.json'));
// Load electron-builder first: its modules import each other in a fixed order
const { build } = require('electron-builder');
const { NsisTarget } = require(path.join(libRoot, 'out/targets/nsis/NsisTarget.js'));

/** Total size and number of files the exe has to unpack. */
function measure(dir) {
  const sizes = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => statSync(path.join(entry.parentPath, entry.name)).size);
  return { bytes: sizes.reduce((sum, size) => sum + size, 0), files: sizes.length };
}

const computeFinalScript = NsisTarget.prototype.computeFinalScript;
if (typeof computeFinalScript !== 'function') throw new Error('electron-builder changed: NsisTarget.computeFinalScript is missing');
let patched = false;
NsisTarget.prototype.computeFinalScript = function (script, ...rest) {
  if (this.isPortable) {
    const appDirs = [...this.archs.values()];
    if (appDirs.length !== 1) throw new Error('The portable launcher supports one architecture per exe');
    script = patchPortableScript(script, { buildId: randomUUID(), ...measure(appDirs[0]) });
    patched = true;
  }
  return computeFinalScript.call(this, script, ...rest);
};

await build({ projectDir: desktopDir, config: 'electron-builder.yml', win: ['portable'] });
if (!patched) throw new Error('The portable launcher was built without the AgenticDeck changes');
