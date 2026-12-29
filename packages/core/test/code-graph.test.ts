import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearRepoMapCache,
  codeImpactTool,
  createDefaultTools,
  formatCodeImpact,
  getCodeGraph,
  getCodeImpact,
  getRepoMap,
  GitService,
  IMPACT_LIST_CAPS,
  IMPACT_MAX_CHARS,
  repoMapStats,
  toolTargets,
} from '../src/index.js';

const dirs: string[] = [];
beforeEach(() => clearRepoMapCache());
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function write(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content);
  }
}

async function workspace(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-graph-'));
  dirs.push(root);
  await write(root, files);
  return root;
}

/** Importers of each file: { 'b.ts': ['a.ts'] }. */
async function importers(root: string): Promise<Record<string, string[]>> {
  const graph = await getCodeGraph(root);
  return Object.fromEntries([...graph.importers].map(([file, from]) => [file, [...from.keys()].sort()]));
}

function runTool(root: string, args: Record<string, unknown>) {
  const ctx = { workspacePath: root, sessionId: 's', turnId: 't', overflowDir: path.join(root, '.tmp'), git: new GitService() };
  return codeImpactTool.execute(args, ctx, 'call');
}

describe('TS/JS imports', () => {
  it('resolves .js specifiers to TypeScript, extensionless paths, folders and assets', async () => {
    const root = await workspace({
      'src/a.ts': "import { b } from './b.js';\nimport c from './c';\nimport './style.css?inline';\nexport * from './dir';\n",
      'src/b.ts': "import {\n  type C,\n  other as o,\n} from './c.jsx';\nconst d = await import('../d.mjs');\n",
      'src/c.tsx': "type T = import('./dir/index').T;\nconst x = require('./plain');\n",
      'src/dir/index.ts': 'export type T = 1;\n',
      'src/plain.js': '',
      'src/style.css': '',
      'd.mts': "import '../outside';\nimport fs from 'node:fs';\nimport './missing.js';\n",
    });
    expect(await importers(root)).toEqual({
      'src/b.ts': ['src/a.ts'],
      'src/c.tsx': ['src/a.ts', 'src/b.ts'],
      'src/style.css': ['src/a.ts'],
      'src/dir/index.ts': ['src/a.ts', 'src/c.tsx'],
      'd.mts': ['src/b.ts'],
      'src/plain.js': ['src/c.tsx'],
    });
    const graph = await getCodeGraph(root);
    expect(graph.importers.get('src/c.tsx')!.get('src/b.ts')).toEqual(['C', 'other']);
    expect(graph.importers.get('src/c.tsx')!.get('src/a.ts')).toEqual(['default']);
    expect(graph.importers.get('src/dir/index.ts')!.get('src/a.ts')).toEqual(['*']);
  });

  it('ignores imports inside comments, strings, templates and after regex literals with quotes', async () => {
    const root = await workspace({
      'a.ts': [
        "// import './x.js';",
        "/* import './x.js'; */",
        "const s = \"import './x.js'\";",
        "const t = `\nimport './x.js';\n`;",
        "const quote = /['\"`]/;",
        "obj.require('./x.js');",
        "import { y } from './y.js';",
      ].join('\n'),
      'x.ts': '',
      'y.ts': '',
    });
    expect(await importers(root)).toEqual({ 'y.ts': ['a.ts'] });
  });

  it('resolves workspace packages to their source, with exports, subpaths and patterns', async () => {
    const root = await workspace({
      'packages/core/package.json': JSON.stringify({
        name: '@acme/core',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './deep': './dist/inner/deep.js',
          './features/*': './dist/features/*.js',
        },
      }),
      'packages/core/src/index.ts': '',
      'packages/core/src/inner/deep.ts': '',
      'packages/core/src/features/one.ts': '',
      'packages/plain/package.json': JSON.stringify({ name: 'plain', main: 'lib.js' }),
      'packages/plain/lib.js': '',
      'packages/broken/package.json': '{ not json',
      'app/main.ts': [
        "import '@acme/core';",
        "import '@acme/core/deep';",
        "import '@acme/core/features/one';",
        "import 'plain';",
        "import 'react';",
      ].join('\n'),
    });
    expect(await importers(root)).toEqual({
      'packages/core/src/index.ts': ['app/main.ts'],
      'packages/core/src/inner/deep.ts': ['app/main.ts'],
      'packages/core/src/features/one.ts': ['app/main.ts'],
      'packages/plain/lib.js': ['app/main.ts'],
    });
  });
});

describe('Python imports', () => {
  it('resolves absolute, relative and submodule imports', async () => {
    const root = await workspace({
      'backend/app/__init__.py': '',
      'backend/app/models.py': '"""\nimport app.util\n"""\n',
      'backend/app/util.py': 'from .models import (\n    User,  # the user\n    Team as T,\n)\nfrom . import models\n',
      'backend/app/logging.py': '',
      'backend/app/sub/__init__.py': 'VERSION = 1\n',
      'backend/app/sub/deep.py': 'from ..util import helper\nimport logging\n',
      'backend/tests/test_models.py': 'import app.models as m, os\nfrom app.sub import deep, VERSION\n',
    });
    expect(await importers(root)).toEqual({
      'backend/app/models.py': ['backend/app/util.py', 'backend/tests/test_models.py'],
      'backend/app/util.py': ['backend/app/sub/deep.py'],
      'backend/app/sub/deep.py': ['backend/tests/test_models.py'],
      'backend/app/sub/__init__.py': ['backend/tests/test_models.py'],
    });
    const graph = await getCodeGraph(root);
    expect(graph.importers.get('backend/app/models.py')!.get('backend/app/util.py')).toEqual(['User', 'Team', '*']);
  });
});

describe('GDScript imports', () => {
  it('resolves preload, load and extends within the Godot project', async () => {
    const root = await workspace({
      'game/project.godot': '',
      'game/actors/base.gd': 'class_name Actor extends Node2D\n',
      'game/actors/player.gd':
        'extends Actor\nconst Gun = preload("res://items/gun.gd")\n# preload("res://items/old.gd")\nvar s = load("../levels/one.tscn")\n',
      'game/actors/boss.gd': 'extends "res://actors/base.gd"\nfunc f():\n\tcfg.load("res://items/old.gd")\n',
      'game/items/gun.gd': 'extends Node\n',
      'game/items/old.gd': '',
      'game/levels/one.tscn': '',
      'other/project.godot': '',
      'other/thing.gd': 'extends Actor\n',
    });
    expect(await importers(root)).toEqual({
      'game/actors/base.gd': ['game/actors/boss.gd', 'game/actors/player.gd'],
      'game/items/gun.gd': ['game/actors/player.gd'],
      'game/levels/one.tscn': ['game/actors/player.gd'],
    });
  });
});

describe('incremental graph', () => {
  it('re-reads only changed files and follows added and deleted ones', async () => {
    const root = await workspace({ 'a.ts': "import './b.js';\n", 'b.ts': '', 'c.ts': '' });
    const first = await getCodeGraph(root);
    expect(await getCodeGraph(root)).toBe(first);

    // Shares the scan with the repo map: nothing is read twice
    await getRepoMap(root, 1000);
    expect(repoMapStats().lastParsed).toBe(0);

    await write(root, { 'a.ts': "import './c.js';\nimport './late.js';\n" });
    await getRepoMap(root, 1000);
    expect(repoMapStats().lastParsed).toBe(1);
    expect(await importers(root)).toEqual({ 'c.ts': ['a.ts'] });

    // An unchanged importer picks up a file that appears later, and loses one that goes away
    await write(root, { 'late.ts': '' });
    expect(await importers(root)).toEqual({ 'c.ts': ['a.ts'], 'late.ts': ['a.ts'] });
    await fs.rm(path.join(root, 'c.ts'));
    expect(await importers(root)).toEqual({ 'late.ts': ['a.ts'] });
    await fs.rm(path.join(root, 'a.ts'));
    expect(await importers(root)).toEqual({});
  });
});

describe('getCodeImpact', () => {
  it('stops at depth 2 and survives cycles and self-imports', async () => {
    const root = await workspace({
      'a.ts': "import './b.js';\nimport './a.js';\n",
      'b.ts': "import './a.js';\n",
      'c.ts': "import './b.js';\n",
      'd.ts': "import './c.js';\n",
    });
    const impact = (await getCodeImpact(root, 'a.ts'))!;
    expect(impact.direct).toEqual([{ path: 'b.ts' }]);
    expect(impact.indirect).toEqual([{ path: 'c.ts', via: 'b.ts' }]);
    expect(await getCodeImpact(root, 'nope.ts')).toBeNull();
  });

  it('separates exact edges, tests and possible name matches', async () => {
    const root = await workspace({
      'src/price.ts': 'export function total() {}\nexport const TAX = 1;\n',
      'src/all.ts': "import { TAX } from './price.js';\n",
      'src/shop.ts': "import { total } from './price.js';\n",
      'src/other.ts': '\nfunction total() {}\nconst totals = 1;\n',
      'src/totals.ts': 'const totals = 1;\n',
      'test/shop.test.ts': "import '../src/shop.js';\n",
      'test/unit.test.ts': "import '../src/price.js';\n",
      'e2e/price.spec.ts': '',
    });
    const impact = (await getCodeImpact(root, 'src/price.ts', 'total'))!;
    expect(impact.symbolFound).toBe(true);
    expect(impact.direct).toEqual([{ path: 'src/shop.ts', namesSymbol: true }, { path: 'src/all.ts' }]);
    expect(impact.tests).toEqual([
      { path: 'test/unit.test.ts', match: 'exact' },
      { path: 'e2e/price.spec.ts', match: 'possible' },
      { path: 'test/shop.test.ts', match: 'exact', via: 'src/shop.ts' },
    ]);
    expect(impact.mentions).toEqual([{ path: 'src/other.ts', line: 2 }]);

    const text = formatCodeImpact(impact);
    expect(text).toMatch(/Direct importers, exact.*\(2\):\n- src\/shop\.ts \[imports total\]/);
    expect(text).toContain('e2e/price.spec.ts [possible');
    expect(text).toMatch(/possible \(may be an unrelated symbol\) \(1\):\n- src\/other\.ts:2/);
  });
});

describe('code_impact tool', () => {
  it('is a read-only default tool whose path the permission rules see', () => {
    expect(createDefaultTools()).toContain(codeImpactTool);
    expect(codeImpactTool.riskLevel).toBe('read');
    expect(toolTargets('code_impact', { path: 'src/a.ts' }).paths).toEqual(['src/a.ts']);
  });

  it('accepts call-like symbols and reports bad input as errors', async () => {
    const root = await workspace({ 'a.ts': 'export function run() {}\n', 'm.go': 'package m\n' });
    const ok = await runTool(root, { path: './a.ts', symbol: 'App.run()' });
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain('Impact of changing a.ts (symbol run)');
    expect((await runTool(root, { path: 'a.ts', symbol: 'gone' })).content).toContain('"gone" does not appear');
    expect((await runTool(root, { path: 'm.go' })).content).toContain('only followed for TS/JS, Python and GDScript');
    for (const args of [{}, { path: 'b.ts' }, { path: '../x.ts' }, { path: 'a.ts', symbol: 'a b' }]) {
      expect((await runTool(root, args)).isError).toBe(true);
    }
  });

  it('caps every list and the whole answer, the same way each time', async () => {
    const files: Record<string, string> = { 'core.ts': 'export const thing = 1;\n' };
    const long = 'long-folder-name/'.repeat(8);
    for (let i = 0; i < 60; i++) {
      const n = String(i).padStart(2, '0');
      files[`${long}direct${n}.ts`] = `import { thing } from '${'../'.repeat(8)}core.js';\n`;
      files[`${long}far${n}.ts`] = `import './direct${n}.js';\n`;
      files[`${long}t${n}.test.ts`] = `import './direct${n}.js';\n`;
      files[`other${n}.ts`] = 'const thing = 2;\n';
    }
    const root = await workspace(files);
    const { content } = await runTool(root, { path: 'core.ts', symbol: 'thing' });
    expect(content.length).toBeLessThanOrEqual(IMPACT_MAX_CHARS);
    expect(content).toContain('(60):');
    expect(content).toMatch(/\+\d+ more not shown/);
    expect(content.trimEnd().endsWith('...')).toBe(false);
    clearRepoMapCache();
    expect((await runTool(root, { path: 'core.ts', symbol: 'thing' })).content).toBe(content);

    // Short paths: the caps of the lists decide
    const impact = (await getCodeImpact(root, 'core.ts', 'thing'))!;
    const short = formatCodeImpact({ ...impact, direct: impact.direct.map((_, i) => ({ path: `d${i}.ts` })), indirect: [], tests: [] });
    expect(short.match(/^- d\d+\.ts$/gm)).toHaveLength(IMPACT_LIST_CAPS.direct);
    expect(short.match(/^- other\d+\.ts:1$/gm)).toHaveLength(IMPACT_LIST_CAPS.mentions);
  });
});
