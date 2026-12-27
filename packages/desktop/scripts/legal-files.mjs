/** Copies the license files to `<outDir>/legal`, which electron-builder.yml ships as `resources/legal`. */
import fs from 'node:fs';
import path from 'node:path';
import { legalFiles } from '../../../scripts/third-party-notices.mjs';

export function copyLegalFiles(outDir, repoDir) {
  const legalDir = path.join(outDir, 'legal');
  fs.mkdirSync(legalDir, { recursive: true });
  for (const [name, source] of Object.entries(legalFiles(repoDir))) {
    fs.copyFileSync(source, path.join(legalDir, name));
  }
}
