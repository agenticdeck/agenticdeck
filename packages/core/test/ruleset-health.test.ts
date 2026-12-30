import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyGlossaryIndex,
  applyRulesetSync,
  computeRepoRulesetHealth,
  DEFAULT_CLAUDE_SETTINGS,
  DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS,
  evaluateRepoRulesetHealth,
  planRulesetSync,
  type RulesetHealthReport,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-ruleset-health-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

function findCheck(report: RulesetHealthReport, id: string) {
  const check = report.checks.find((c) => c.id === id);
  expect(check, `missing check ${id}`).toBeDefined();
  return check!;
}

describe('ruleset-health', () => {
  it('passes all 6 checks when instruction chars are within the local-model limit', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    const syncedPlan = await planRulesetSync(dir);

    const report = evaluateRepoRulesetHealth({
      plan: syncedPlan,
      claudeMdRaw: '# Agent instructions\n\n@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      instructionChars: 4000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });

    expect(report.status).toBe('pass');
    expect(report.counts).toEqual({ pass: 6, warn: 0, fail: 0 });
    expect(report.checks.every((c) => !c.fixable)).toBe(true);
    expect(report.instructionLimit).toBe(DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS);
    expect(report.instructionChars).toBe(4000);
  });

  it('passes all file/git checks on a freshly synced managed repo with indexed glossary', async () => {
    const dir = await makeTempRepo();
    const initialPlan = await planRulesetSync(dir);
    const applyRes = await applyRulesetSync(initialPlan);
    expect(applyRes.ok).toBe(true);

    const glossaryPath = path.join(dir, 'GLOSSARY.md');
    const glossaryRaw = await fs.readFile(glossaryPath, 'utf8');
    await fs.writeFile(glossaryPath, applyGlossaryIndex(glossaryRaw), 'utf8');

    const syncedPlan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(syncedPlan, {
      isGitRepo: true,
      hasWorkBranch: true,
      hasRemote: true,
      currentBranch: 'work',
    });

    expect(report.status).toBe('pass');
    expect(report.counts).toEqual({ pass: 7, warn: 0, fail: 0 });
    expect(findCheck(report, 'managed-blocks')).toMatchObject({ status: 'pass', fixable: false });
    expect(findCheck(report, 'claude-import')).toMatchObject({ status: 'pass', fixable: false });
    expect(findCheck(report, 'claude-settings')).toMatchObject({ status: 'pass', fixable: false });
    expect(findCheck(report, 'glossary')).toMatchObject({ status: 'pass', fixable: false });
    expect(findCheck(report, 'glossary-hygiene')).toMatchObject({ status: 'pass', fixable: false });
    expect(findCheck(report, 'git-branch-remote')).toMatchObject({ status: 'pass', fixable: false });
    expect(findCheck(report, 'instruction-budget')).toMatchObject({ status: 'pass', fixable: false });
    expect(report.checks.every((c) => !c.fixable)).toBe(true);
    expect(report.instructionChars).toBeGreaterThan(0);
    expect(report.instructionChars).toBeLessThanOrEqual(report.instructionLimit);
  });

  it('flags missing files as fail + fixable on an unconfigured repo', async () => {
    const dir = await makeTempRepo();
    const plan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(plan, {
      isGitRepo: true,
      hasWorkBranch: false,
      hasRemote: false,
    });

    expect(report.status).toBe('fail');
    expect(findCheck(report, 'managed-blocks')).toMatchObject({ status: 'fail', fixable: true });
    expect(findCheck(report, 'claude-import')).toMatchObject({ status: 'fail', fixable: true });
    expect(findCheck(report, 'claude-settings')).toMatchObject({ status: 'fail', fixable: true });
    expect(findCheck(report, 'glossary')).toMatchObject({ status: 'fail', fixable: true });
    expect(findCheck(report, 'git-branch-remote')).toMatchObject({ status: 'fail', fixable: false });
    expect(findCheck(report, 'instruction-budget')).toMatchObject({ status: 'pass', fixable: false });
  });

  it('warns on locally edited managed blocks and marks them fixable', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));

    const agentsPath = path.join(dir, 'AGENTS.md');
    const content = await fs.readFile(agentsPath, 'utf8');
    await fs.writeFile(
      agentsPath,
      content.replace('## Branch workflow', '## Branch workflow (local tweak)'),
      'utf8'
    );

    const plan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(plan, {
      isGitRepo: true,
      hasWorkBranch: true,
      hasRemote: true,
    });

    expect(report.status).toBe('warn');
    expect(findCheck(report, 'managed-blocks')).toMatchObject({ status: 'warn', fixable: true });
  });

  it('reports invalid .claude/settings.json as fail and not auto-fixable', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    await fs.writeFile(path.join(dir, '.claude', 'settings.json'), '{ broken json', 'utf8');

    const plan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(plan, {
      isGitRepo: true,
      hasWorkBranch: true,
      hasRemote: true,
    });

    expect(findCheck(report, 'claude-settings')).toMatchObject({ status: 'fail', fixable: false });
  });

  it('warns when .claude/settings.json output limits exceed defaults', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    const raised = {
      ...DEFAULT_CLAUDE_SETTINGS,
      env: {
        ...DEFAULT_CLAUDE_SETTINGS.env,
        BASH_MAX_OUTPUT_LENGTH: '50000',
      },
    };
    await fs.writeFile(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify(raised, null, 2),
      'utf8'
    );

    const plan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(plan, {
      isGitRepo: true,
      hasWorkBranch: true,
      hasRemote: true,
    });

    expect(findCheck(report, 'claude-settings')).toMatchObject({ status: 'warn', fixable: false });
  });

  it('flags missing env keys or deny rules in .claude/settings.json as fail and fixable', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    await fs.writeFile(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { deny: [] } }, null, 2),
      'utf8'
    );

    const plan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(plan, {
      isGitRepo: true,
      hasWorkBranch: true,
      hasRemote: true,
    });

    expect(findCheck(report, 'claude-settings')).toMatchObject({ status: 'fail', fixable: true });
  });

  it('flags CLAUDE.md without @AGENTS.md as fail and fixable', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# Project instructions\n\nSome text.\n', 'utf8');

    const plan = await planRulesetSync(dir);
    const report = await computeRepoRulesetHealth(plan, {
      isGitRepo: true,
      hasWorkBranch: true,
      hasRemote: true,
    });

    expect(findCheck(report, 'claude-import')).toMatchObject({ status: 'fail', fixable: true });
  });

  it('warns when git remote is missing or folder is not a git repo', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    const plan = await planRulesetSync(dir);

    const noRemote = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      instructionChars: 1000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: false },
    });
    expect(findCheck(noRemote, 'git-branch-remote')).toMatchObject({ status: 'warn', fixable: false });

    const notGit = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      instructionChars: 1000,
      git: { isGitRepo: false, hasWorkBranch: false, hasRemote: false },
    });
    expect(findCheck(notGit, 'git-branch-remote')).toMatchObject({ status: 'warn', fixable: false });
  });

  it('warns when combined project instructions exceed the default local-model limit', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    const plan = await planRulesetSync(dir);

    const report = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      instructionChars: DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS + 500,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });

    expect(report.status).toBe('warn');
    expect(findCheck(report, 'instruction-budget')).toMatchObject({ status: 'warn', fixable: false });
    expect(findCheck(report, 'instruction-budget').detail).toContain(
      (DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS + 500).toLocaleString('en-US')
    );
  });

  it('ignores disabled optional section headings in detectLegacyDuplicateRules when activeSectionIds is provided', async () => {
    const { detectLegacyDuplicateRules } = await import('../src/context/ruleset-blocks.js');
    const md = [
      '# Agent instructions',
      '',
      '## Local builds',
      '',
      'Custom local builds instructions.',
      '',
      '## Releases',
      '',
      'Custom release instructions.',
      '',
      '## Testing',
      '',
      'Duplicate testing rules.',
    ].join('\n');

    const withAll = detectLegacyDuplicateRules(md);
    expect(withAll.headings).toEqual(['Local builds', 'Releases', 'Testing']);

    const withDefaultActive = detectLegacyDuplicateRules(md, [
      'project-conventions',
      'branch-workflow',
      'start-of-chat-check',
      'saving-quota-and-context',
      'feature-map',
      'doing-a-change',
      'testing',
      'local-tools',
    ]);
    expect(withDefaultActive.hasDuplicates).toBe(true);
    expect(withDefaultActive.headings).toEqual(['Testing']);
  });

  it('reports glossary-hygiene warn/fail and glossary-notes based on branch', async () => {
    const dir = await makeTempRepo();
    await applyRulesetSync(await planRulesetSync(dir));
    const plan = await planRulesetSync(dir);

    const missingIndex = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      glossaryRaw: '# Glossary\n\n## Features\n\n### One\n- **Depends on:**\n  - Alpha\n',
      instructionChars: 1000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });
    expect(findCheck(missingIndex, 'glossary-hygiene')).toMatchObject({
      status: 'warn',
      fixable: false,
    });

    const badList = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      glossaryRaw: '# Glossary\n\n## Features\n\n### One\n- **Depends on:** Zeta, Alpha\n',
      instructionChars: 1000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });
    expect(findCheck(badList, 'glossary-hygiene')).toMatchObject({
      status: 'fail',
      fixable: false,
    });

    const notesOnWork = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      glossaryNotes: ['foo.md'],
      currentBranch: 'work',
      instructionChars: 1000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });
    expect(findCheck(notesOnWork, 'glossary-notes')).toMatchObject({
      status: 'fail',
      fixable: false,
    });

    const notesOnOther = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      glossaryNotes: ['foo.md'],
      currentBranch: 'feature/x',
      instructionChars: 1000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });
    expect(findCheck(notesOnOther, 'glossary-notes')).toMatchObject({
      status: 'warn',
      fixable: false,
    });

    const notesOnChain = evaluateRepoRulesetHealth({
      plan,
      claudeMdRaw: '@AGENTS.md\n',
      claudeSettingsRaw: JSON.stringify(DEFAULT_CLAUDE_SETTINGS),
      glossaryExists: true,
      glossaryNotes: ['foo.md'],
      currentBranch: 'agenticdeck-chain/abc-123',
      instructionChars: 1000,
      git: { isGitRepo: true, hasWorkBranch: true, hasRemote: true },
    });
    expect(notesOnChain.checks.find((c) => c.id === 'glossary-notes')).toBeUndefined();
  });
});
