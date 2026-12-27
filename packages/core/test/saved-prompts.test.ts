import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deleteSavedPrompt, listSavedPrompts, parsePromptFile, saveSavedPrompt } from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function workspace() {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-prompts-'));
  dirs.push(d);
  return d;
}

describe('saved prompts', () => {
  it('parses front matter', () => {
    expect(parsePromptFile('---\r\ndescription: "Fix it"\r\nargument-hint: <issue>\r\n---\r\nBody $ARGUMENTS\r\n')).toEqual({
      meta: { description: 'Fix it', 'argument-hint': '<issue>' },
      body: 'Body $ARGUMENTS',
    });
    expect(parsePromptFile('Just text')).toEqual({ meta: {}, body: 'Just text' });
  });

  it('reads .localcode/prompts and .claude/commands, AgenticDeck first on clashes', async () => {
    const d = await workspace();
    await fs.mkdir(path.join(d, '.claude', 'commands', 'git'), { recursive: true });
    await fs.writeFile(path.join(d, '.claude', 'commands', 'review.md'), '---\ndescription: Review code\n---\nReview $ARGUMENTS');
    await fs.writeFile(path.join(d, '.claude', 'commands', 'git', 'sync.md'), '# Sync the branch\nRun git pull.');
    await fs.writeFile(path.join(d, '.claude', 'commands', 'shared.md'), 'claude copy');
    await fs.writeFile(path.join(d, '.claude', 'commands', 'empty.md'), '   ');
    await saveSavedPrompt(d, 'shared', 'localcode copy');

    const prompts = await listSavedPrompts(d);
    expect(prompts.map((p) => p.name)).toEqual(['git:sync', 'review', 'shared']);
    expect(prompts[0]).toMatchObject({ description: 'Sync the branch', source: 'claude', file: '.claude/commands/git/sync.md' });
    expect(prompts[1]).toMatchObject({ description: 'Review code', body: 'Review $ARGUMENTS' });
    expect(prompts[2]).toMatchObject({ body: 'localcode copy', source: 'localcode' });
  });

  it('saves, overwrites and deletes AgenticDeck prompts', async () => {
    const d = await workspace();
    const saved = await saveSavedPrompt(d, 'Fix-Tests', 'Run the tests and fix failures.', 'Fix tests');
    expect(saved).toMatchObject({ name: 'fix-tests', file: '.localcode/prompts/fix-tests.md' });
    expect(await fs.readFile(path.join(d, '.localcode', 'prompts', 'fix-tests.md'), 'utf8')).toBe(
      '---\ndescription: Fix tests\n---\nRun the tests and fix failures.\n'
    );
    await saveSavedPrompt(d, 'fix-tests', 'v2');
    expect((await listSavedPrompts(d))[0].body).toBe('v2');
    expect(await deleteSavedPrompt(d, 'fix-tests')).toBe(true);
    expect(await deleteSavedPrompt(d, 'fix-tests')).toBe(false);
    expect(await listSavedPrompts(d)).toEqual([]);
  });

  it('rejects bad names and empty prompts', async () => {
    const d = await workspace();
    await expect(saveSavedPrompt(d, '../evil', 'x')).rejects.toThrow(/names/);
    await expect(saveSavedPrompt(d, 'ok', '  ')).rejects.toThrow(/empty/);
    expect(await deleteSavedPrompt(d, '../x')).toBe(false);
  });
});
