import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyLegalFiles } from '../scripts/legal-files.mjs';

const desktopDir = path.resolve(__dirname, '..');

describe('license files in the desktop builds', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-files-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (file: string, text: string) => {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  const shipped = (name: string) => fs.readFileSync(path.join(dir, 'out/legal', name), 'utf8');

  it.each([
    ['private repo', 'public-repo/THIRD_PARTY_NOTICES.md'],
    ['public export', 'THIRD_PARTY_NOTICES.md'],
  ])('copies both files in the %s layout', (_layout, notices) => {
    write('LICENSE', 'the license');
    write(notices, 'the notices');
    copyLegalFiles(path.join(dir, 'out'), dir);
    expect(shipped('LICENSE')).toBe('the license');
    expect(shipped('THIRD_PARTY_NOTICES.md')).toBe('the notices');
  });

  it('fails the build when a file is missing', () => {
    write('LICENSE', 'the license');
    expect(() => copyLegalFiles(path.join(dir, 'out'), dir)).toThrow();
  });

  it('is wired into the build script and the packaging config', () => {
    const prepare = fs.readFileSync(path.join(desktopDir, 'scripts/prepare-desktop.mjs'), 'utf8');
    expect(prepare).toContain('copyLegalFiles(outDir)');
    const config = fs.readFileSync(path.join(desktopDir, 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n');
    // Top level, so it applies to both Windows and Linux
    expect(config).toMatch(/^extraResources:\n  - from: dist\/legal\n    to: legal$/m);
  });
});
