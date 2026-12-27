import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_MENTION_FILE_BYTES,
  mentionAttachments,
  mentionCliNote,
  mentionSuggestions,
  parseMentionTokens,
  rankPathEntries,
  resolveMentions,
  type MentionContext,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function workspace() {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-mentions-'));
  dirs.push(d);
  await fs.mkdir(path.join(d, 'src', 'utils'), { recursive: true });
  await fs.mkdir(path.join(d, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(d, 'src', 'app.ts'), 'export const app = 1;\n');
  await fs.writeFile(path.join(d, 'src', 'utils', 'math.ts'), 'export const add = 1;\n');
  await fs.writeFile(path.join(d, 'node_modules', 'x', 'index.js'), 'skip me');
  await fs.writeFile(path.join(d, 'big.txt'), 'a'.repeat(MAX_MENTION_FILE_BYTES + 10));
  await fs.writeFile(path.join(d, 'bin.dat'), Buffer.from([1, 0, 2, 0]));
  return d;
}

describe('parseMentionTokens', () => {
  it('finds @tokens, skips emails, strips trailing punctuation, dedupes', () => {
    expect(parseMentionTokens('see @src/app.ts, and @diff. mail a@b.com (@process:web) @diff')).toEqual([
      'src/app.ts',
      'diff',
      'process:web',
    ]);
    expect(parseMentionTokens('@src/')).toEqual(['src/']);
  });
});

describe('rankPathEntries', () => {
  it('ranks by basename match and derives folders', () => {
    const files = ['src/app.ts', 'src/utils/math.ts', 'docs/app-notes.md'];
    const ranked = rankPathEntries(files, 'app');
    expect(ranked[0]).toEqual({ value: 'src/app.ts', kind: 'file' });
    expect(rankPathEntries(files, 'utils')[0]).toEqual({ value: 'src/utils/', kind: 'folder' });
    expect(rankPathEntries(files, 'smt').map((e) => e.value)).toContain('src/utils/math.ts'); // fuzzy
    expect(rankPathEntries(files, 'zzz')).toEqual([]);
  });
});

describe('resolveMentions', () => {
  it('inlines files (truncated, binary noted), folder listings, diff and process logs; skips unknowns', async () => {
    const root = await workspace();
    const ctx: MentionContext = {
      workspacePath: root,
      getDiff: async () => 'diff --git a/x b/x\n+new line',
      listProcesses: () => [{ id: 'p1', name: 'web', command: 'pnpm dev', status: 'running' }],
      getProcessLogs: (id) => (id === 'p1' ? ['ready on http://localhost:5173'] : []),
    };
    const mentions = await resolveMentions(
      'Fix @src/app.ts using @src/utils/ and @big.txt @bin.dat @diff @process:web @process:nope @someone @../outside',
      ctx
    );
    const byToken = Object.fromEntries(mentions.map((m) => [m.token, m]));
    expect(Object.keys(byToken)).toEqual(['src/app.ts', 'src/utils/', 'big.txt', 'bin.dat', 'diff', 'process:web']);
    expect(byToken['src/app.ts']).toMatchObject({ kind: 'file', relPath: 'src/app.ts', content: 'export const app = 1;\n' });
    expect(byToken['src/utils/']).toMatchObject({ kind: 'folder', relPath: 'src/utils' });
    expect(byToken['src/utils/'].content).toContain('src/utils/math.ts');
    expect(byToken['big.txt'].content).toContain('[truncated');
    expect(byToken['bin.dat'].content).toContain('binary file');
    expect(byToken.diff.content).toContain('+new line');
    expect(byToken['process:web'].content).toContain('ready on http://localhost:5173');

    const atts = mentionAttachments(mentions);
    expect(atts.every((a) => a.mention && a.kind === 'file' && a.textContent)).toBe(true);
    expect(atts[1].name).toBe('@src/utils/ (folder listing)');

    const note = mentionCliNote(mentions);
    expect(note).toContain('Mentioned paths (read them yourself)');
    expect(note).toContain(`- src/app.ts (${path.join(root, 'src', 'app.ts')})`);
    expect(note).toContain('- src/utils/');
    expect(note).toContain('+new line');
    expect(note).toContain('ready on http://localhost:5173');
    expect(note).not.toContain('export const app'); // CLIs read files themselves
  });

  it('empty diff and no processes still give a clear note', async () => {
    const root = await workspace();
    const mentions = await resolveMentions('@diff @process', {
      workspacePath: root,
      getDiff: async () => '',
      listProcesses: () => [],
    });
    expect(mentions.map((m) => m.content)).toEqual(['(no uncommitted changes)', '(no dev processes)']);
  });
});

describe('mentionSuggestions', () => {
  it('lists @diff and processes first, skips node_modules (no git: folder walk)', async () => {
    const root = await workspace();
    const entries = await mentionSuggestions(
      {
        workspacePath: root,
        listProcesses: () => [{ id: 'p1', name: 'web', command: 'pnpm dev', status: 'running' }],
      },
      ''
    );
    expect(entries.slice(0, 3).map((e) => e.value)).toEqual(['diff', 'process', 'process:web']);
    expect(entries.some((e) => e.value.includes('node_modules'))).toBe(false);
    expect(entries.some((e) => e.value === 'src/app.ts')).toBe(true);
    const proc = await mentionSuggestions({ workspacePath: root, listProcesses: () => [] }, 'proc');
    expect(proc.some((e) => e.kind === 'process')).toBe(false);
  });
});
