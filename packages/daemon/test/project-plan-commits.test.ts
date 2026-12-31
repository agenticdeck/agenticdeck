import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from '@local-code/core';
import type { JobChain } from '../src/runtime/job-chains.js';
import { collectPhaseCommitShas, listAddedCommits } from '../src/runtime/project-plan-commits.js';

let repo = '';
afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

const git = async (...args: string[]) => (await runGit(args, { cwd: repo })).stdout.trim();

async function commit(file: string): Promise<string> {
  await fs.writeFile(path.join(repo, file), `${file}\n`, 'utf8');
  await git('add', '-A');
  await git('commit', '-m', file);
  return git('rev-parse', 'HEAD');
}

describe('phase commits', () => {
  it('keeps only the job commits, newest first, and drops reverted ones', async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-commits-'));
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test User');
    const base = await commit('base');
    const first = await commit('first');
    const second = await commit('second');
    expect(await listAddedCommits(repo, base, second)).toEqual([second, first]);

    await commit('unrelated');
    const fix = await commit('fix');
    const chains = [{ jobs: [{ status: 'done', commits: [first, second] }, { status: 'done', commits: [fix] }] }];
    const collect = () => collectPhaseCommitShas(repo, chains as unknown as JobChain[]);
    expect((await collect()).commits).toEqual([fix, second, first]);

    await git('revert', '--no-edit', second);
    expect((await collect()).commits).toEqual([fix, first]);
  });
});
