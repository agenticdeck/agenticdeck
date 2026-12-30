import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REPO_RULESET_CONFIG,
  normalizeRepoRulesetConfig,
} from '../../core/src/context/ruleset-sections';
import { ARCHITECTURE_PLANNING_PROMPT, NEW_PROJECT_STARTER_PROMPT } from '../src/starter-prompts';
import type { RulesetPlanResponse } from '../src/types';
import {
  buildLegacyRulesCleanupPrompt,
  BUILTIN_RULESET_ID,
  builtinRuleset,
  isManagedRuleset,
} from '../src/utils/rulesets';
import {
  configFromFormValues,
  formValuesFromConfig,
  parseDenyPathsText,
  rulesetStatusFromHealth,
  summarizeManagedPlanStatus,
} from '../src/utils/ruleset-setup';

describe('ruleset setup form helpers', () => {
  it('round-trips form values and preserves unrelated section overrides', () => {
    const base = normalizeRepoRulesetConfig({
      branches: { work: 'dev', main: 'release' },
      languages: { chat: 'Spanish', code: 'English', product: 'English' },
      commands: { check: 'pnpm check', singleTest: 'pnpm test:one', build: 'pnpm build' },
      enabledSections: ['releases'],
      disabledSections: ['local-tools'],
      claudeDenyPaths: ['Read(./dist/**)'],
    });
    const form = formValuesFromConfig(base);
    expect(form.enableLocalBuilds).toBe(true);
    expect(form.enableReleases).toBe(true);
    expect(form.claudeDenyPathsText).toBe('Read(./dist/**)');

    const next = configFromFormValues(
      {
        ...form,
        enableLocalBuilds: false,
        enableReleases: false,
        claudeDenyPathsText: './dist/**, ./coverage/**\nRead(./tmp/**)',
      },
      base
    );
    expect(next.enabledSections).not.toContain('releases');
    expect(next.disabledSections).toContain('local-builds');
    expect(next.disabledSections).toContain('local-tools');
    expect(next.claudeDenyPaths).toEqual(['./dist/**', './coverage/**', 'Read(./tmp/**)']);
    expect(parseDenyPathsText('a, b\nc\n\n')).toEqual(['a', 'b', 'c']);
  });

  it('switches the visual-style section on and off', () => {
    const form = formValuesFromConfig(normalizeRepoRulesetConfig({}));
    expect(form.enableVisualStyle).toBe(false);

    const on = configFromFormValues({ ...form, enableVisualStyle: true });
    expect(on.enabledSections).toEqual(['visual-style']);

    const base = normalizeRepoRulesetConfig(on);
    expect(formValuesFromConfig(base).enableVisualStyle).toBe(true);
    const off = configFromFormValues({ ...form, enableVisualStyle: false }, base);
    expect(off.enabledSections).toEqual([]);
    expect(off.disabledSections).toEqual([]);
  });

  it('summarizes managed plan status clearly', () => {
    const basePlan: RulesetPlanResponse = {
      workspaceId: 'w1',
      cwd: '/repo',
      mode: 'managed',
      rulesetId: BUILTIN_RULESET_ID,
      hasConfigFile: true,
      isEmptyRepo: false,
      isGitRepo: true,
      turnRunning: false,
      config: DEFAULT_REPO_RULESET_CONFIG,
      legacyMarker: null,
      legacyDuplicateRules: { hasDuplicates: false, headings: [], hasLegacyMarker: false },
      blocks: [],
      extraBlockIds: [],
      files: [],
      snapshots: [],
      hasChanges: false,
      hasConflicts: false,
      summary: {
        blocks: { missing: 0, current: 8, outdated: 0, editedLocally: 0 },
        files: { create: 0, update: 0, unchanged: 5, conflict: 0 },
      },
    };

    expect(summarizeManagedPlanStatus(basePlan)).toContain('in sync');
    expect(summarizeManagedPlanStatus({ ...basePlan, turnRunning: true })).toContain('turn is currently running');
    expect(
      summarizeManagedPlanStatus({
        ...basePlan,
        hasConflicts: true,
        summary: { ...basePlan.summary, files: { ...basePlan.summary.files, conflict: 1 } },
      })
    ).toContain('Conflict in 1 file');
    expect(
      summarizeManagedPlanStatus({
        ...basePlan,
        hasChanges: true,
        summary: { ...basePlan.summary, blocks: { ...basePlan.summary.blocks, missing: 2, outdated: 1 } },
      })
    ).toContain('2 missing, 1 outdated');
    expect(
      summarizeManagedPlanStatus({
        ...basePlan,
        summary: { ...basePlan.summary, blocks: { ...basePlan.summary.blocks, editedLocally: 1 } },
      })
    ).toContain('1 local edit kept');

    const passPlan: RulesetPlanResponse = {
      ...basePlan,
      health: {
        status: 'pass',
        checks: [],
        counts: { pass: 6, warn: 0, fail: 0 },
        instructionChars: 4000,
        instructionLimit: 18000,
      },
    };
    expect(rulesetStatusFromHealth(passPlan)).toBe('synced');
    expect(summarizeManagedPlanStatus(passPlan)).toContain('All 6 health checks passing');

    const nonFixableWarnPlan: RulesetPlanResponse = {
      ...basePlan,
      health: {
        status: 'warn',
        checks: [
          {
            id: 'instruction-budget',
            label: 'Instructions within local-model limit',
            status: 'warn',
            detail: '19,000 / 18,000 chars — exceeds default local-model limit.',
            fixable: false,
          },
        ],
        counts: { pass: 5, warn: 1, fail: 0 },
        instructionChars: 19000,
        instructionLimit: 18000,
      },
    };
    expect(rulesetStatusFromHealth(nonFixableWarnPlan)).toBe('synced');
    expect(summarizeManagedPlanStatus(nonFixableWarnPlan)).toContain('1 warning');

    const fixableWarnPlan: RulesetPlanResponse = {
      ...basePlan,
      health: {
        status: 'warn',
        checks: [
          {
            id: 'managed-blocks',
            label: 'AGENTS.md managed blocks',
            status: 'warn',
            detail: '1 block edited locally (hash mismatch).',
            fixable: true,
          },
        ],
        counts: { pass: 5, warn: 1, fail: 0 },
        instructionChars: 13000,
        instructionLimit: 18000,
      },
    };
    expect(rulesetStatusFromHealth(fixableWarnPlan)).toBe('outdated');
    expect(summarizeManagedPlanStatus(fixableWarnPlan)).toContain('1 warning');

    const failPlan: RulesetPlanResponse = {
      ...basePlan,
      health: {
        status: 'fail',
        checks: [],
        counts: { pass: 3, warn: 1, fail: 2 },
        instructionChars: 19000,
        instructionLimit: 18000,
      },
    };
    expect(rulesetStatusFromHealth(failPlan)).toBe('outdated');
    expect(summarizeManagedPlanStatus(failPlan)).toContain('2 failed, 1 warning');
  });
});

describe('managed ruleset prompts and mode check', () => {
  it('detects whether a ruleset uses the managed built-in engine', () => {
    const builtin = builtinRuleset();
    const custom = { id: 'custom', name: 'Custom', ruleset: 'custom' };
    const editedBuiltin = { id: BUILTIN_RULESET_ID, name: builtin.name, ruleset: 'edited text' };

    expect(isManagedRuleset(builtin, [builtin, custom])).toBe(true);
    expect(isManagedRuleset(custom, [builtin, custom])).toBe(false);
    expect(isManagedRuleset(editedBuiltin, [editedBuiltin, custom])).toBe(false);
  });

  it('builds a safe one-time cleanup prompt for duplicated legacy rules', () => {
    const prompt = buildLegacyRulesCleanupPrompt(['Branch workflow', 'Feature map'], true);
    expect(prompt).toContain('## Branch workflow');
    expect(prompt).toContain('## Feature map');
    expect(prompt).toContain('localcode-ruleset');
    expect(prompt).toContain('Never edit or delete anything inside the managed blocks');
    expect(prompt).toContain('Stop and wait for my approval');
  });

  it('offers an architecture-planning prompt that does not ask the agent to write standard rules', () => {
    expect(ARCHITECTURE_PLANNING_PROMPT).toContain('already set up');
    expect(ARCHITECTURE_PLANNING_PROMPT).toContain('Do NOT rewrite or duplicate');
    expect(ARCHITECTURE_PLANNING_PROMPT).not.toContain('### File 3: `AGENTS.md`');
    expect(NEW_PROJECT_STARTER_PROMPT).toContain('### File 3: `AGENTS.md`');
  });
});
