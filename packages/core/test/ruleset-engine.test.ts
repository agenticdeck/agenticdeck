import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_RULESET_ID,
  BUILTIN_RULESET_SECTIONS,
  RULESET_CONFIG_FILE,
  applyRulesetSync,
  branchWorkflowRules,
  formatLegacyRulesetMarker,
  isManagedBuiltinRuleset,
  legacyRulesetSyncStatus,
  normalizeRepoRulesetConfig,
  parseLegacyRulesetMarker,
  parseManagedBlocks,
  planRulesetSync,
  readRepoRulesetConfig,
  renderManagedBlock,
  renderStarterPromptRules,
  rulesetContentHash,
  serializeRepoRulesetConfig,
  writeBranchWorkflowRules,
} from '@local-code/core';
import { NEW_PROJECT_STARTER_PROMPT } from '../../web/src/starter-prompts.js';
import { rulesetHash } from '../../web/src/utils/rulesets.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'localcode-ruleset-engine-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('ruleset sections and single source of truth', () => {
  it('defines unique stable section IDs and generates the starter prompt rules from the same sections', () => {
    const ids = BUILTIN_RULESET_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('branch-workflow');
    expect(ids).toContain('project-conventions');
    expect(ids).toContain('testing');

    const starterRules = renderStarterPromptRules();
    expect(NEW_PROJECT_STARTER_PROMPT).toContain(starterRules);
    expect(rulesetContentHash(NEW_PROJECT_STARTER_PROMPT)).toBe(rulesetHash(NEW_PROJECT_STARTER_PROMPT));
  });

  it('renders per-repo branches, languages, and commands into section text', async () => {
    const dir = await makeTempRepo();
    const plan = await planRulesetSync(dir, {
      config: {
        branches: { work: 'dev', main: 'release' },
        languages: { chat: 'French', code: 'English', product: 'Spanish' },
        commands: { check: 'pnpm check', singleTest: 'pnpm test:one', build: 'pnpm build:app' },
        enabledSections: ['releases'],
      },
    });
    const byId = new Map(plan.blocks.map((b) => [b.id, b]));
    expect(byId.get('project-conventions')?.renderedBlock).toContain('French');
    expect(byId.get('project-conventions')?.renderedBlock).toContain('Product text: Spanish.');
    expect(byId.get('project-conventions')?.renderedBlock).toContain('`pnpm check`');
    expect(byId.get('project-conventions')?.renderedBlock).toContain('`pnpm test:one`');
    expect(byId.get('project-conventions')?.renderedBlock).toContain('`pnpm build:app`');
    expect(byId.get('branch-workflow')?.renderedBlock).toContain('`dev` branch');
    expect(byId.get('branch-workflow')?.renderedBlock).toContain('`release`');
    expect(byId.get('start-of-chat-check')?.renderedBlock).toContain('HEAD...origin/dev');
    expect(byId.get('testing')?.renderedBlock).toContain('`pnpm check`');
    expect(byId.get('testing')?.renderedBlock).toContain('`pnpm test:one`');
    expect(byId.get('local-builds')?.renderedBlock).toContain('`pnpm build:app`');
    expect(byId.get('releases')?.renderedBlock).toContain('on `dev`');
  });

  it('adds visual-style only for repos that list it in enabledSections', async () => {
    const dir = await makeTempRepo();
    const off = await planRulesetSync(dir);
    expect(off.blocks.map((b) => b.id)).not.toContain('visual-style');

    await fs.mkdir(path.join(dir, '.localcode'), { recursive: true });
    await fs.writeFile(path.join(dir, RULESET_CONFIG_FILE), JSON.stringify({ enabledSections: ['visual-style'] }));
    const on = await planRulesetSync(dir);
    const block = on.blocks.find((b) => b.id === 'visual-style');
    expect(block?.action).toBe('insert');
    for (const text of ['docs/STYLE_GUIDE.md', 'need_improvement/new_version/', 'Only the owner approves']) {
      expect(block?.renderedBlock).toContain(text);
    }
    expect(on.config.enabledSections).toEqual(['visual-style']);
  });

  it('keeps branchWorkflowRules in sync with the managed branch-workflow block', () => {
    const config = normalizeRepoRulesetConfig({ branches: { work: 'work', main: 'main' } });
    const section = BUILTIN_RULESET_SECTIONS.find((s) => s.id === 'branch-workflow')!;
    const expected = renderManagedBlock('branch-workflow', section.render(config)).block;
    expect(branchWorkflowRules('work', 'main')).toBe(expected);
  });

  it('drops unknown fields and refuses secret-like values in config', async () => {
    const normalized = normalizeRepoRulesetConfig({
      branches: { work: 'work', main: 'main' },
      ...({ apiKey: 'should-not-persist', token: 'abc' } as Record<string, unknown>),
    });
    const serialized = serializeRepoRulesetConfig(normalized) as Record<string, unknown>;
    expect(serialized).not.toHaveProperty('apiKey');
    expect(serialized).not.toHaveProperty('token');

    const dir = await makeTempRepo();
    const plan = await planRulesetSync(dir, {
      config: { commands: { check: 'TOKEN=ghp_1234567890123456789012345 pnpm test' } },
    });
    expect(plan.hasConflicts).toBe(true);
    expect(plan.files.find((f) => f.path === RULESET_CONFIG_FILE)?.action).toBe('conflict');

    const applied = await applyRulesetSync(plan);
    expect(applied.ok).toBe(false);
    expect(applied.reason).toBe('conflicts');
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('planRulesetSync and applyRulesetSync', () => {
  it('plans without writing anything, then applies cleanly and is idempotent', async () => {
    const dir = await makeTempRepo();

    const plan1 = await planRulesetSync(dir, {
      config: {
        branches: { work: 'work', main: 'main' },
        languages: { chat: 'French', code: 'English' },
        commands: { check: 'pnpm test' },
      },
    });
    expect(plan1.mode).toBe('managed');
    expect(plan1.hasChanges).toBe(true);
    expect(plan1.hasConflicts).toBe(false);
    expect(plan1.blocks.every((b) => b.state === 'missing')).toBe(true);
    expect(plan1.files.every((f) => f.action === 'create')).toBe(true);
    // Plan must perform zero writes
    expect(await fs.readdir(dir)).toEqual([]);

    const res1 = await applyRulesetSync(plan1);
    expect(res1.ok).toBe(true);
    expect(res1.writtenFiles).toEqual([
      RULESET_CONFIG_FILE,
      'AGENTS.md',
      'CLAUDE.md',
      '.claude/settings.json',
      'GLOSSARY.md',
    ]);

    const readCfg = await readRepoRulesetConfig(dir);
    expect(readCfg.exists).toBe(true);
    expect(readCfg.error).toBeNull();
    expect(readCfg.config?.commands.check).toBe('pnpm test');

    // Second plan should see everything current and unchanged
    const plan2 = await planRulesetSync(dir);
    expect(plan2.hasChanges).toBe(false);
    expect(plan2.hasConflicts).toBe(false);
    expect(plan2.blocks.every((b) => b.state === 'current')).toBe(true);
    expect(plan2.files.every((f) => f.action === 'unchanged')).toBe(true);

    // Applying a clean plan is a no-op
    const res2 = await applyRulesetSync(plan2);
    expect(res2.ok).toBe(true);
    expect(res2.writtenFiles).toEqual([]);
  });

  it('reuses an existing legacy branch-workflow block in place instead of duplicating it', async () => {
    const dir = await makeTempRepo();
    const legacyAgents = `<!-- localcode-ruleset: localcode@4b17620c -->
# Agent instructions

<!-- local_code:branch-workflow:start -->
## Branch workflow

- All work in this repo happens on the \`work\` branch, shared by every chat and agent.
- Never commit to, push to, or merge into \`main\` yourself. \`main\` only gets work when the user asks to merge \`work\` (via a pull request).
- This repo is used from more than one computer. Before starting a task, make sure you have GitHub's latest version: \`git fetch origin\`, \`git switch work\`, then \`git pull --ff-only origin work\`. AgenticDeck also does this automatically when "Always push" is on.
- If that update fails, stop and tell the user before changing code; never discard local changes to make it work. If GitHub can't be reached, say that the copy may be out of date.
- AgenticDeck commits and pushes every change to \`origin/work\` after each chat turn, so you don't need to push. If you do commit yourself, use clear messages. When you mention this, say AgenticDeck will commit and push to \`work\` **at the end of this reply** (not "after this reply", which sounds like it waits for another message).
- If a pull or push reports conflicts, stop and tell the user. Never \`git push --force\` or rewrite the history of \`work\` or \`main\`.
- The \`localcode-chats\` branch holds AgenticDeck's encrypted chat sync and is managed by the app: never check it out, commit to it or push it yourself. Only the app force-pushes it (when it squashes that branch), never \`work\` or \`main\`.
<!-- local_code:branch-workflow:end -->

## Repo-specific notes

Keep this paragraph untouched.
`;
    await fs.writeFile(path.join(dir, 'AGENTS.md'), legacyAgents, 'utf8');

    const plan = await planRulesetSync(dir);
    expect(plan.legacyMarker).toEqual({
      id: 'localcode',
      hash: '4b17620c',
      raw: '<!-- localcode-ruleset: localcode@4b17620c -->',
    });
    const bw = plan.blocks.find((b) => b.id === 'branch-workflow')!;
    expect(bw.state).toBe('outdated');
    expect(bw.storedHash).toBeNull();

    const applied = await applyRulesetSync(plan);
    expect(applied.ok).toBe(true);

    const updated = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8');
    // Exactly one branch-workflow block, updated in place with a hash
    expect(updated.match(/local_code:branch-workflow:start/g)).toHaveLength(1);
    expect(updated).toMatch(/<!-- local_code:branch-workflow:start hash=[0-9a-f]{8} -->/);
    // Legacy header marker and repo-specific notes outside blocks stay intact
    expect(updated).toContain('<!-- localcode-ruleset: localcode@4b17620c -->');
    expect(updated).toContain('## Repo-specific notes\n\nKeep this paragraph untouched.');
    // Branch workflow stayed before Repo-specific notes
    expect(updated.indexOf('local_code:branch-workflow:end')).toBeLessThan(updated.indexOf('## Repo-specific notes'));

    // writeBranchWorkflowRules afterwards also updates the same hashed block without duplicating
    const autoSyncFiles = await writeBranchWorkflowRules(dir, 'dev', 'main');
    expect(autoSyncFiles).toEqual(['AGENTS.md']);
    const afterAutoSync = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(afterAutoSync.match(/local_code:branch-workflow:start/g)).toHaveLength(1);
    expect(afterAutoSync).toContain('`dev` branch');

    const planDev = await planRulesetSync(dir, { config: { branches: { work: 'dev' } } });
    expect(planDev.blocks.find((b) => b.id === 'branch-workflow')?.state).toBe('current');
  });

  it('tracks missing, current, outdated, and edited-locally states and never overwrites local edits or outside text', async () => {
    const dir = await makeTempRepo();
    const initial = await planRulesetSync(dir, { config: { branches: { work: 'work', main: 'main' } } });
    expect((await applyRulesetSync(initial)).ok).toBe(true);

    // Add outside prose and make a local edit inside the `testing` block
    const agentsPath = path.join(dir, 'AGENTS.md');
    let content = await fs.readFile(agentsPath, 'utf8');
    content = `<!-- custom-header -->\n${content}\n## My custom appendix\nDo not delete.\n`;
    content = content.replace(
      'Report failures and skipped checks plainly.',
      'Report failures loudly and include logs.'
    );
    await fs.writeFile(agentsPath, content, 'utf8');

    // Now change branch & enable `local-builds` via config
    const nextPlan = await planRulesetSync(dir, {
      config: {
        branches: { work: 'develop', main: 'main' },
        commands: { build: 'pnpm build:local' },
      },
    });
    const stateOf = (id: string) => nextPlan.blocks.find((b) => b.id === id)?.state;
    expect(stateOf('branch-workflow')).toBe('outdated');
    expect(stateOf('start-of-chat-check')).toBe('outdated');
    expect(stateOf('saving-quota-and-context')).toBe('current');
    expect(stateOf('testing')).toBe('edited-locally');
    expect(stateOf('local-builds')).toBe('missing');

    const applied = await applyRulesetSync(nextPlan);
    expect(applied.ok).toBe(true);
    expect(applied.skippedBlocks).toEqual(['testing']);

    const after = await fs.readFile(agentsPath, 'utf8');
    // Outdated blocks updated
    expect(after).toContain('`develop` branch');
    expect(after).toContain('HEAD...origin/develop');
    // Missing block inserted
    expect(after).toContain('<!-- local_code:local-builds:start hash=');
    expect(after).toContain('`pnpm build:local`');
    // Local edit inside `testing` preserved verbatim
    expect(after).toContain('Report failures loudly and include logs.');
    // Outside prose preserved verbatim
    expect(after.startsWith('<!-- custom-header -->\n')).toBe(true);
    expect(after).toContain('## My custom appendix\nDo not delete.');

    // Re-planning still classifies `testing` as edited-locally and needs no changes
    const verifyPlan = await planRulesetSync(dir);
    expect(verifyPlan.hasChanges).toBe(false);
    expect(verifyPlan.blocks.find((b) => b.id === 'testing')?.state).toBe('edited-locally');
    expect(verifyPlan.blocks.find((b) => b.id === 'branch-workflow')?.state).toBe('current');
  });

  it('never overwrites a locally edited legacy unhashed branch-workflow block', async () => {
    const dir = await makeTempRepo();
    const customLegacy = `# Agent instructions

<!-- local_code:branch-workflow:start -->
## Branch workflow

- Our custom team branch policy.
<!-- local_code:branch-workflow:end -->
`;
    await fs.writeFile(path.join(dir, 'AGENTS.md'), customLegacy, 'utf8');

    const plan = await planRulesetSync(dir);
    expect(plan.blocks.find((b) => b.id === 'branch-workflow')?.state).toBe('edited-locally');

    const applied = await applyRulesetSync(plan);
    expect(applied.ok).toBe(true);
    expect(applied.skippedBlocks).toEqual(['branch-workflow']);

    const after = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(after).toContain('Our custom team branch policy.');
    expect(after.match(/local_code:branch-workflow:start/g)).toHaveLength(1);
  });

  it('preserves CRLF across AGENTS.md, CLAUDE.md, .claude/settings.json, GLOSSARY.md, and config', async () => {
    const dir = await makeTempRepo();
    const firstPlan = await planRulesetSync(dir);
    await applyRulesetSync(firstPlan);

    // Convert all 5 files to CRLF
    for (const rel of [RULESET_CONFIG_FILE, 'AGENTS.md', 'CLAUDE.md', '.claude/settings.json', 'GLOSSARY.md']) {
      const abs = path.join(dir, ...rel.split('/'));
      const lf = await fs.readFile(abs, 'utf8');
      await fs.writeFile(abs, lf.replace(/\n/g, '\r\n'), 'utf8');
    }

    // CRLF alone must NOT trigger any outdated/edited-locally state or changes
    const crlfCleanPlan = await planRulesetSync(dir);
    expect(crlfCleanPlan.hasChanges).toBe(false);
    expect(crlfCleanPlan.blocks.every((b) => b.state === 'current')).toBe(true);

    // Now force updates on CRLF files (change work branch, add deny path, drop @AGENTS.md, trim GLOSSARY)
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# Repo\r\n\r\nExisting notes.\r\n', 'utf8');
    await fs.writeFile(path.join(dir, 'GLOSSARY.md'), '# Glossary\r\n\r\n## Auth\r\n### Login\r\n', 'utf8');
    const crlfUpdatePlan = await planRulesetSync(dir, {
      config: { branches: { work: 'dev' }, claudeDenyPaths: ['dist/**'] },
    });
    expect(crlfUpdatePlan.hasChanges).toBe(true);
    expect((await applyRulesetSync(crlfUpdatePlan)).ok).toBe(true);

    for (const rel of [RULESET_CONFIG_FILE, 'AGENTS.md', 'CLAUDE.md', '.claude/settings.json', 'GLOSSARY.md']) {
      const raw = await fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');
      expect(raw).toContain('\r\n');
      expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    }
  });

  it('merges CLAUDE.md, .claude/settings.json, and GLOSSARY.md without removing existing content', async () => {
    const dir = await makeTempRepo();
    await fs.mkdir(path.join(dir, '.claude'), { recursive: true });

    await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# My Project\n\nKeep this Claude note.\n', 'utf8');
    await fs.writeFile(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          customTop: true,
          env: { BASH_MAX_OUTPUT_LENGTH: '12000', MY_CUSTOM_ENV: 'yes' },
          permissions: {
            allow: ['Bash(pnpm test)'],
            deny: ['Read(./secrets/**)'],
          },
        },
        null,
        2
      ),
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'GLOSSARY.md'),
      '# Feature Map\n\n## Billing\n\n### Invoices\n- **What:** Generates invoices.\n',
      'utf8'
    );

    const plan = await planRulesetSync(dir, {
      config: { claudeDenyPaths: ['node_modules/**', 'Read(./build/**)'] },
    });
    const applied = await applyRulesetSync(plan);
    expect(applied.ok).toBe(true);

    const claudeMd = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toBe('# My Project\n\n@AGENTS.md\n\nKeep this Claude note.\n');

    const settings = JSON.parse(await fs.readFile(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(settings.customTop).toBe(true);
    expect(settings.env.BASH_MAX_OUTPUT_LENGTH).toBe('12000'); // user override preserved
    expect(settings.env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS).toBe('6000'); // missing default added
    expect(settings.env.MY_CUSTOM_ENV).toBe('yes');
    expect(settings.attribution).toEqual({ commit: '', pr: '' });
    expect(settings.permissions.allow).toEqual(['Bash(pnpm test)']);
    expect(settings.permissions.deny).toContain('Read(./secrets/**)');
    expect(settings.permissions.deny).toContain('Read(./.env)');
    expect(settings.permissions.deny).toContain('Read(./node_modules/**)');
    expect(settings.permissions.deny).toContain('Read(./build/**)');

    const glossary = await fs.readFile(path.join(dir, 'GLOSSARY.md'), 'utf8');
    expect(glossary).toContain('### Invoices\n- **What:** Generates invoices.');
    expect(glossary).toContain('## How to use this file');
    expect(glossary).toContain('## Architecture in one minute');
    expect(glossary).toContain('## Rules that protect the project');
    // Existing ### entries already exist, so no dummy `## Features` section is added
    expect(glossary).not.toContain('### Example feature (planned)');

    // A glossary that already has Compatibility rules + How to use + Architecture stays untouched
    await fs.writeFile(
      path.join(dir, 'GLOSSARY.md'),
      '# Map\n\n## How to use this file\nCustom.\n\n## Architecture in one minute\nCustom.\n\n### Foo\n\n## Compatibility rules (don\'t break these)\nCustom.\n',
      'utf8'
    );
    const planCompat = await planRulesetSync(dir);
    expect(planCompat.files.find((f) => f.path === 'GLOSSARY.md')?.action).toBe('unchanged');
  });

  it('refuses to write if any managed file changed on disk since the plan was computed', async () => {
    const dir = await makeTempRepo();
    const plan = await planRulesetSync(dir);
    expect(plan.hasChanges).toBe(true);

    // Concurrent edit creates AGENTS.md after plan was taken
    await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Concurrent write\n', 'utf8');

    const applied = await applyRulesetSync(plan);
    expect(applied.ok).toBe(false);
    expect(applied.reason).toBe('files-changed');
    expect(applied.changedFiles).toEqual(['AGENTS.md']);
    expect(applied.writtenFiles).toEqual([]);

    // Nothing else was created and AGENTS.md was not clobbered
    expect(await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8')).toBe('# Concurrent write\n');
    await expect(fs.access(path.join(dir, 'CLAUDE.md'))).rejects.toThrow();

    // Also refuses re-applying an already-applied stale plan
    const freshPlan = await planRulesetSync(dir);
    expect((await applyRulesetSync(freshPlan)).ok).toBe(true);
    const replay = await applyRulesetSync(freshPlan);
    expect(replay.ok).toBe(false);
    expect(replay.reason).toBe('files-changed');
    expect(replay.writtenFiles).toEqual([]);
  });

  it('flags conflicts on invalid .claude/settings.json or malformed AGENTS.md markers and ignores fenced markers', async () => {
    const dir = await makeTempRepo();
    await fs.mkdir(path.join(dir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(dir, '.claude', 'settings.json'), '{ broken json', 'utf8');

    const badSettingsPlan = await planRulesetSync(dir);
    expect(badSettingsPlan.hasConflicts).toBe(true);
    expect(badSettingsPlan.files.find((f) => f.path === '.claude/settings.json')?.action).toBe('conflict');
    const badRes = await applyRulesetSync(badSettingsPlan);
    expect(badRes.ok).toBe(false);
    expect(badRes.reason).toBe('conflicts');
    expect(await fs.readFile(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe('{ broken json');

    // Fix settings, introduce unclosed marker in AGENTS.md
    await fs.rm(path.join(dir, '.claude', 'settings.json'));
    await fs.writeFile(
      path.join(dir, 'AGENTS.md'),
      '# Rules\n\n<!-- local_code:testing:start hash=12345678 -->\n## Testing\n',
      'utf8'
    );
    const unclosedPlan = await planRulesetSync(dir);
    expect(unclosedPlan.hasConflicts).toBe(true);
    expect(unclosedPlan.files.find((f) => f.path === 'AGENTS.md')?.conflictReason).toContain('Unclosed');

    // Markers inside fenced code blocks must be ignored by parseManagedBlocks
    const fencedDoc = [
      '# Docs',
      '```markdown',
      '<!-- local_code:testing:start hash=12345678 -->',
      'Example only',
      '```',
      '',
      branchWorkflowRules('work', 'main'),
    ].join('\n');
    const parsed = parseManagedBlocks(fencedDoc);
    expect(parsed.conflicts).toEqual([]);
    expect(parsed.blocks.map((b) => b.id)).toEqual(['branch-workflow']);
  });

  it('keeps legacy localcode-ruleset markers readable and routes custom rulesets to prompt sync', async () => {
    const dir = await makeTempRepo();
    const customText = 'My custom team rules';
    const marker = formatLegacyRulesetMarker('team-rules', rulesetContentHash(customText));
    await fs.writeFile(path.join(dir, 'AGENTS.md'), `${marker}\n# Team rules\n`, 'utf8');

    expect(parseLegacyRulesetMarker(`${marker}\n`)).toEqual({
      id: 'team-rules',
      hash: rulesetContentHash(customText),
      raw: marker,
    });
    expect(legacyRulesetSyncStatus(`${marker}\n`, 'team-rules', customText)).toBe('synced');
    expect(legacyRulesetSyncStatus(`${marker}\n`, 'team-rules', 'changed')).toBe('outdated');
    expect(legacyRulesetSyncStatus('# No marker', 'team-rules', customText)).toBe('never');

    expect(isManagedBuiltinRuleset(BUILTIN_RULESET_ID)).toBe(true);
    expect(isManagedBuiltinRuleset(BUILTIN_RULESET_ID, true)).toBe(false);
    expect(isManagedBuiltinRuleset('team-rules')).toBe(false);

    const customPlan = await planRulesetSync(dir, {
      rulesetId: 'team-rules',
      customRulesetText: customText,
    });
    expect(customPlan.mode).toBe('prompt');
    expect(customPlan.legacySyncStatus).toBe('synced');
    expect(customPlan.hasChanges).toBe(false);
    expect(customPlan.files).toEqual([]);

    const customApply = await applyRulesetSync(customPlan);
    expect(customApply.ok).toBe(true);
    expect(customApply.writtenFiles).toEqual([]);
    expect(await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8')).toBe(`${marker}\n# Team rules\n`);
  });
});
