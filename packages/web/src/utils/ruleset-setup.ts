import type {
  RepoRulesetConfig,
  ResolvedRepoRulesetConfig,
  RulesetSectionId,
} from '../../../core/src/context/ruleset-sections';
import type { RulesetPlanResponse } from '../types';
import type { RulesetSyncStatus } from './rulesets';

export interface RulesetSetupFormValues {
  workBranch: string;
  mainBranch: string;
  chatLanguage: string;
  codeLanguage: string;
  productLanguage: string;
  checkCommand: string;
  singleTestCommand: string;
  buildCommand: string;
  enableLocalBuilds: boolean;
  enableReleases: boolean;
  enableVisualStyle: boolean;
  /** Raw comma- or newline-separated extra deny paths for `.claude/settings.json`. */
  claudeDenyPathsText: string;
}

export function formValuesFromConfig(config: ResolvedRepoRulesetConfig): RulesetSetupFormValues {
  const enabled = new Set(config.enabledSections);
  const disabled = new Set(config.disabledSections);
  const enableLocalBuilds =
    !disabled.has('local-builds') && (enabled.has('local-builds') || Boolean(config.commands.build));
  const enableReleases = !disabled.has('releases') && enabled.has('releases');
  const enableVisualStyle = !disabled.has('visual-style') && enabled.has('visual-style');

  return {
    workBranch: config.branches.work,
    mainBranch: config.branches.main,
    chatLanguage: config.languages.chat,
    codeLanguage: config.languages.code,
    productLanguage: config.languages.product,
    checkCommand: config.commands.check,
    singleTestCommand: config.commands.singleTest,
    buildCommand: config.commands.build,
    enableLocalBuilds,
    enableReleases,
    enableVisualStyle,
    claudeDenyPathsText: config.claudeDenyPaths.join('\n'),
  };
}

export function parseDenyPathsText(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Converts form values into a `Partial<RepoRulesetConfig>`, preserving any unrelated
 * enabled/disabled section overrides already present in `baseConfig`.
 */
export function configFromFormValues(
  values: RulesetSetupFormValues,
  baseConfig?: ResolvedRepoRulesetConfig | null
): Partial<RepoRulesetConfig> {
  const enabled = new Set<RulesetSectionId>(baseConfig?.enabledSections ?? []);
  const disabled = new Set<RulesetSectionId>(baseConfig?.disabledSections ?? []);

  if (values.enableLocalBuilds) {
    enabled.add('local-builds');
    disabled.delete('local-builds');
  } else {
    enabled.delete('local-builds');
    if (values.buildCommand.trim()) disabled.add('local-builds');
    else disabled.delete('local-builds');
  }

  if (values.enableReleases) {
    enabled.add('releases');
    disabled.delete('releases');
  } else {
    enabled.delete('releases');
    disabled.delete('releases');
  }

  if (values.enableVisualStyle) {
    enabled.add('visual-style');
    disabled.delete('visual-style');
  } else {
    enabled.delete('visual-style');
    disabled.delete('visual-style');
  }

  return {
    branches: {
      work: values.workBranch.trim() || 'work',
      main: values.mainBranch.trim() || 'main',
    },
    languages: {
      chat: values.chatLanguage.trim() || 'the language the user writes in',
      code: values.codeLanguage.trim() || 'English',
      product: values.productLanguage.trim(),
    },
    commands: {
      check: values.checkCommand.trim(),
      singleTest: values.singleTestCommand.trim(),
      build: values.buildCommand.trim(),
    },
    enabledSections: [...enabled],
    disabledSections: [...disabled],
    claudeDenyPaths: parseDenyPathsText(values.claudeDenyPathsText),
  };
}

/** Maps a managed repo plan (and its real health report) to the top-bar amber-dot status. */
export function rulesetStatusFromHealth(plan: RulesetPlanResponse): RulesetSyncStatus {
  if (!plan.hasConfigFile && plan.blocks.every((b) => b.state === 'missing')) {
    return 'never';
  }
  if (plan.health) {
    if (plan.health.status === 'fail') return 'outdated';
    if (plan.health.checks.some((c) => c.status === 'warn' && c.fixable)) return 'outdated';
    return plan.hasConflicts || plan.hasChanges ? 'outdated' : 'synced';
  }
  return plan.hasConflicts || plan.hasChanges ? 'outdated' : 'synced';
}

/** Short label for the top-bar Ruleset menu based on a managed plan and its health report. */
export function summarizeManagedPlanStatus(plan: RulesetPlanResponse): string {
  if (plan.hasConflicts) {
    const n = plan.summary.files.conflict;
    return `Conflict in ${n} file${n === 1 ? '' : 's'} — open Set up / update rules to review.`;
  }
  if (plan.turnRunning) {
    return 'A turn is currently running in this folder.';
  }
  if (!plan.hasConfigFile && plan.blocks.every((b) => b.state === 'missing')) {
    return 'This repo has not been set up with managed rules yet.';
  }
  if (plan.health) {
    const { fail, warn, pass } = plan.health.counts;
    if (fail === 0 && warn === 0) {
      return `All ${pass} health checks passing.`;
    }
    const parts: string[] = [];
    if (fail > 0) parts.push(`${fail} failed`);
    if (warn > 0) parts.push(`${warn} warning${warn === 1 ? '' : 's'}`);
    return `Health check: ${parts.join(', ')}.`;
  }
  const parts: string[] = [];
  if (plan.summary.blocks.missing > 0) parts.push(`${plan.summary.blocks.missing} missing`);
  if (plan.summary.blocks.outdated > 0) parts.push(`${plan.summary.blocks.outdated} outdated`);
  if (plan.summary.blocks.editedLocally > 0) {
    parts.push(`${plan.summary.blocks.editedLocally} edited locally`);
  }
  if (plan.hasChanges) {
    return parts.length > 0
      ? `Managed rules need update (${parts.join(', ')}).`
      : 'Managed rules files have updates ready.';
  }
  if (plan.summary.blocks.editedLocally > 0) {
    return `Up to date (${plan.summary.blocks.editedLocally} local edit${plan.summary.blocks.editedLocally === 1 ? '' : 's'} kept).`;
  }
  return 'This repo is in sync with the managed built-in ruleset.';
}
