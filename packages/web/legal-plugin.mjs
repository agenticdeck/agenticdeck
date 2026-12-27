/**
 * Build-time modules for Settings → About:
 *   virtual:app-info     the app version (from the desktop package, the one releases use)
 *   virtual:legal-texts  LICENSE and THIRD_PARTY_NOTICES.md, embedded so they can be read offline
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { legalFiles } from '../../scripts/third-party-notices.mjs';

const REPO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');

const exportString = (name, value) => `export const ${name} = ${JSON.stringify(value)};\n`;

export function legalPlugin(repoDir = REPO_DIR) {
  const modules = {
    'virtual:app-info': function () {
      const file = path.join(repoDir, 'packages/desktop/package.json');
      this.addWatchFile(file);
      return exportString('appVersion', JSON.parse(fs.readFileSync(file, 'utf8')).version);
    },
    'virtual:legal-texts': function () {
      const files = legalFiles(repoDir);
      const read = (file) => {
        this.addWatchFile(file);
        return fs.readFileSync(file, 'utf8');
      };
      return exportString('license', read(files.LICENSE)) + exportString('notices', read(files['THIRD_PARTY_NOTICES.md']));
    },
  };
  return {
    name: 'agenticdeck-legal',
    resolveId: (id) => (Object.hasOwn(modules, id) ? `\0${id}` : undefined),
    load(id) {
      return id.startsWith('\0') ? modules[id.slice(1)]?.call(this) : undefined;
    },
  };
}
