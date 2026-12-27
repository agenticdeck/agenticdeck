import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain build script without types
import { patchPortableScript } from '../scripts/portable-launcher.mjs';

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('electron-builder'));
const libRoot = path.dirname(builderRequire.resolve('app-builder-lib/package.json'));
const original = readFileSync(path.join(libRoot, 'templates/nsis/portable.nsi'), 'utf8');
const build = { buildId: 'build-1', bytes: 1000, files: 7 };

describe('portable launcher', () => {
  const script: string = patchPortableScript(original, build);

  it('only unpacks, and only shows the box, when the folder does not hold this build', () => {
    const at = (text: string) => {
      expect(script.split(text)).toHaveLength(2);
      return script.indexOf(text);
    };
    const order = ['StrCmp $R4 1 lcReuse lcUnpack', 'Call lcShowSplash', 'Nsis7z::Extract', 'FileWrite $R5 "build-1|$R7|$R8"', 'Call lcHideSplash', '  lcReuse:', 'ExecWait'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(script).not.toContain('Banner::');
    expect(script).toContain('0x00141110');
    expect(script).toContain('0x00F0ECEA');
  });

  it('marks the folder as complete only when everything was unpacked', () => {
    expect(script).toContain('IntCmp $R7 1000 0 lcRetry');
    expect(script).toContain('IntCmp $R8 7 lcComplete lcRetry lcComplete');
  });

  it('keeps the unpacked app on exit unless it is a private copy', () => {
    expect(script).toMatch(/StrCmp \$INSTDIR "\$PLUGINSDIR\\app" 0 lcKeep\s+RMDir \/r \$INSTDIR\s+lcKeep:\s+SectionEnd/);
  });

  it('leaves no unresolved template placeholders', () => {
    expect(script).not.toMatch(/@\{|undefined/);
    expect(script.split('"$INSTDIR\\.agenticdeck-build"')).toHaveLength(3);
  });

  it('fails the build when electron-builder changes its launcher', () => {
    expect(() => patchPortableScript(original.replace('!insertmacro extractEmbeddedAppPackage', ''), build)).toThrow(/electron-builder changed/);
  });
});
