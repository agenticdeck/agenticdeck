import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearRepoMapCache,
  dropRepoMapCache,
  extractSymbols,
  getRepoMap,
  renderRepoMap,
  repoMapBudget,
  repoMapStats,
  storedMessagesToLLM,
  estimateTokens,
} from '../src/index.js';

const dirs: string[] = [];
beforeEach(() => clearRepoMapCache());
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function workspace() {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-repomap-'));
  dirs.push(d);
  await fs.mkdir(path.join(d, 'src'), { recursive: true });
  await fs.mkdir(path.join(d, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(
    path.join(d, 'src', 'math.ts'),
    'export function add(a: number, b: number) { return a + b; }\nexport const PI = 3.14;\nfunction hidden() {}\nexport { hidden as visible };\n'
  );
  await fs.writeFile(path.join(d, 'tool.py'), 'def run():\n    pass\n\ndef _private():\n    pass\nclass Runner:\n    pass\n');
  await fs.writeFile(path.join(d, 'README.md'), '# Hi\n');
  await fs.writeFile(path.join(d, 'node_modules', 'x', 'index.js'), 'export function nope() {}\n');
  return d;
}

describe('extractSymbols', () => {
  it('finds exported / top-level symbols per language', () => {
    expect(
      extractSymbols(
        'a.ts',
        'export async function go() {}\nexport default class App {}\nexport interface Opts {}\nexport type Id = string;\nexport { a, b as c };\nconst local = 1;'
      )
    ).toEqual(['go()', 'App', 'Opts', 'Id', 'a', 'c']);
    expect(extractSymbols('m.py', 'def f():\n  def inner(): pass\nasync def g(): pass\nclass K: pass')).toEqual(['f()', 'g()', 'K']);
    expect(extractSymbols('m.go', 'func Exported() {}\nfunc private() {}\nfunc (s *Srv) Serve() {}\ntype Srv struct{}')).toEqual([
      'Exported()',
      'Serve()',
      'Srv',
    ]);
    expect(extractSymbols('lib.rs', 'pub fn a() {}\npub(crate) struct B;\npub const fn c() {}\nfn d() {}')).toEqual([
      'a()',
      'B',
      'c()',
    ]);
    expect(extractSymbols('p.gd', 'class_name Player\nsignal died\nfunc _ready():\nfunc jump():')).toEqual([
      'Player',
      'died',
      'jump()',
    ]);
    expect(extractSymbols('A.cs', 'public sealed class Foo {}\ninternal struct Bar {}')).toEqual(['Foo', 'Bar']);
    expect(extractSymbols('notes.md', 'export function x() {}')).toEqual([]);
  });
});

describe('renderRepoMap', () => {
  it('stays within the budget, prefers files with symbols and notes what was left out', () => {
    const files = Array.from({ length: 300 }, (_, i) => ({
      path: `deep/nested/dir/file${String(i).padStart(3, '0')}.txt`,
      symbols: [],
    }));
    files.push({ path: 'src/core.ts', symbols: ['main()', 'Config'] });
    const text = renderRepoMap(files, 200);
    expect(estimateTokens(text)).toBeLessThanOrEqual(200);
    expect(text).toContain('src/core.ts: main(), Config');
    expect(text).toMatch(/\+\d+ more files not shown/);
    expect(renderRepoMap(files, 0)).toBe('');
  });

  it('prefers files with many importers when the budget is tight, whatever the input order', () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ path: `src/file${String(i).padStart(2, '0')}.ts`, symbols: ['run()'] }));
    const hub = { path: 'src/deep/er/zz-hub.ts', symbols: ['hub()'], importers: 15 };
    expect(renderRepoMap([...files, { ...hub, importers: 0 }], 150)).not.toContain('zz-hub');
    const text = renderRepoMap([...files, hub], 150);
    expect(text).toContain('src/deep/er/zz-hub.ts: hub()');
    expect(estimateTokens(text)).toBeLessThanOrEqual(150);
    expect(renderRepoMap([hub, ...files].reverse(), 150)).toBe(text);
  });

  it('caps symbols per file', () => {
    const symbols = Array.from({ length: 20 }, (_, i) => `s${i}`);
    expect(renderRepoMap([{ path: 'a.ts', symbols }], 1000)).toContain('s11, +8');
  });
});

describe('getRepoMap', () => {
  it('lists workspace files and symbols, skipping node_modules', async () => {
    const d = await workspace();
    const map = await getRepoMap(d, 1000);
    expect(map).toContain('src/math.ts: add(), PI, visible');
    expect(map).toContain('tool.py: run(), Runner');
    expect(map).toContain('README.md');
    expect(map).not.toContain('node_modules');
    expect(map).not.toContain('_private');
  });

  it('drops one folder from the cache (workspace relocate)', async () => {
    const a = await workspace();
    const b = await workspace();
    await getRepoMap(a, 1000);
    await getRepoMap(b, 1000);
    expect(repoMapStats().cachedFolders).toBe(2);
    dropRepoMapCache(a);
    expect(repoMapStats().cachedFolders).toBe(1);
    await getRepoMap(b, 1000);
    expect(repoMapStats().lastParsed).toBe(0);
  });

  it('is cached and only re-reads changed files', async () => {
    const d = await workspace();
    await getRepoMap(d, 1000);
    expect(repoMapStats().lastParsed).toBe(2);
    const again = await getRepoMap(d, 1000);
    expect(repoMapStats().lastParsed).toBe(0);
    expect(again).toContain('add()');

    await fs.writeFile(path.join(d, 'src', 'math.ts'), 'export function multiply() {}\n');
    const changed = await getRepoMap(d, 1000);
    expect(repoMapStats().lastParsed).toBe(1);
    expect(changed).toContain('src/math.ts: multiply()');
    expect(changed).not.toContain('add()');

    await fs.writeFile(path.join(d, 'src', 'new.ts'), 'export class Fresh {}\n');
    expect(await getRepoMap(d, 1000)).toContain('src/new.ts: Fresh');
    expect(repoMapStats().lastParsed).toBe(1);
  });

  it('ranks by the real import graph and follows changed and deleted importers', async () => {
    const d = await workspace();
    await fs.mkdir(path.join(d, 'src', 'x'), { recursive: true });
    await fs.writeFile(path.join(d, 'src', 'x', 'hub.ts'), 'export const hub = 1;\n');
    for (let i = 0; i < 9; i++) {
      await fs.writeFile(path.join(d, 'src', `use${i}.ts`), `import './x/hub.js';\nexport const use${i} = 1;\n`);
    }
    const budget = 60; // room for a few files only
    const map = await getRepoMap(d, budget);
    expect(map).toContain('src/x/hub.ts: hub');
    clearRepoMapCache();
    expect(await getRepoMap(d, budget)).toBe(map);

    for (let i = 0; i < 8; i++) await fs.writeFile(path.join(d, 'src', `use${i}.ts`), `export const use${i} = 1;\n`);
    await fs.rm(path.join(d, 'src', 'use8.ts'));
    const after = await getRepoMap(d, budget);
    expect(repoMapStats().lastParsed).toBe(8);
    expect(after).not.toContain('hub');
  });

  it('is off with a zero budget', async () => {
    const d = await workspace();
    expect(await getRepoMap(d, 0)).toBeNull();
  });

  it('caps the budget to a share of the context window', () => {
    expect(repoMapBudget(undefined, 100000)).toBe(1500);
    expect(repoMapBudget(5000, 8192)).toBe(819);
    expect(repoMapBudget(0, 100000)).toBe(0);
  });

  it('goes into the preamble after the project instructions', () => {
    const msgs = storedMessagesToLLM([], { repoInstructions: 'RULES', repoMap: 'MAP' });
    expect(msgs[1].content).toBe('[Project Instructions]\nRULES\n\n[Repo Map]\nMAP');
  });
});
