import type { AppSettings, RulesetPreset } from '../types';
import { NEW_PROJECT_STARTER_PROMPT } from '../starter-prompts';

/** Same id as core `BUILTIN_RULESET_ID`. */
export const BUILTIN_RULESET_ID = 'localcode';

export function builtinRuleset(): RulesetPreset {
  return { id: BUILTIN_RULESET_ID, name: 'AgenticDeck (built-in)', ruleset: NEW_PROJECT_STARTER_PROMPT };
}

/**
 * `rulesetHash` of every built-in text ever shipped, newest last. A stored built-in that matches one
 * is an old shipped text, not a user edit, so it must not block app updates. When the text changes,
 * append its new hash (a test checks it) and keep the old ones.
 */
export const SHIPPED_BUILTIN_HASHES: readonly string[] = [
  'fdf49c49',
  'b152e28a',
  'd77c7abd',
  '1e1303eb',
  '4078d5b9',
  '12d89f83',
  'e9d0b4e8',
  '3ba90404',
  '281ef7e6',
  '8cf1affd',
  '941c9df4',
  '86509556',
  'd20985f4',
  'dfd1ae7b',
  '2ef281b4',
  '4b17620c',
  '719ff407',
  '3e53f5a8',
  '68d278af',
  '940cd55e',
  'fe5eae36',
  '58a6d656',
  '05153338',
  '10fe90da',
];

/** True for a stored built-in whose text the user really changed. */
function isEditedBuiltin(preset: RulesetPreset): boolean {
  return preset.id === BUILTIN_RULESET_ID && !SHIPPED_BUILTIN_HASHES.includes(rulesetHash(preset.ruleset));
}

type RulesetSettings = Pick<AppSettings, 'rulesetPresets' | 'defaultRulesetPresetId' | 'workspaceRulesetIds'>;

/**
 * All rulesets, built-in first. A stored built-in the user edited replaces the
 * shipped text; otherwise the built-in follows the app's current text.
 */
export function listRulesets(settings: Partial<RulesetSettings>): RulesetPreset[] {
  const stored = settings.rulesetPresets ?? [];
  const builtin = stored.find(isEditedBuiltin);
  return [
    builtin ? { ...builtin, name: builtinRuleset().name } : builtinRuleset(),
    ...stored.filter((p) => p.id !== BUILTIN_RULESET_ID),
  ];
}

/** What to store: drop the built-in when it matches a shipped text, so it keeps getting app updates. */
export function rulesetsToStore(presets: RulesetPreset[]): RulesetPreset[] {
  return presets
    .filter((p) => p.id !== BUILTIN_RULESET_ID || isEditedBuiltin(p))
    .map((p) => ({ ...p, name: p.name.trim() || 'Untitled ruleset' }));
}

export function isBuiltinRulesetEdited(presets: RulesetPreset[]): boolean {
  return presets.some(isEditedBuiltin);
}

/** True when `ruleset` uses the deterministic managed engine instead of prompt-based sync. */
export function isManagedRuleset(ruleset: RulesetPreset, allPresets: RulesetPreset[]): boolean {
  return ruleset.id === BUILTIN_RULESET_ID && !isBuiltinRulesetEdited(allPresets);
}

/** The repo's override if it has one, else the default ruleset. */
export function rulesetForWorkspace(
  settings: Partial<RulesetSettings>,
  workspaceId: string | null | undefined
): { ruleset: RulesetPreset; overridden: boolean } {
  const all = listRulesets(settings);
  const overrideId = workspaceId ? settings.workspaceRulesetIds?.[workspaceId] : undefined;
  const override = overrideId ? all.find((p) => p.id === overrideId) : undefined;
  if (override) return { ruleset: override, overridden: true };
  const fallback = all.find((p) => p.id === settings.defaultRulesetPresetId) ?? all[0];
  return { ruleset: fallback, overridden: false };
}

/** New override map with `workspaceId` set to `rulesetId` (null = back to the default). */
export function withWorkspaceRuleset(
  overrides: Record<string, string> | undefined,
  workspaceId: string,
  rulesetId: string | null
): Record<string, string> {
  const next = { ...(overrides ?? {}) };
  if (rulesetId) next[workspaceId] = rulesetId;
  else delete next[workspaceId];
  return next;
}

/** Short, stable fingerprint of a ruleset's text (FNV-1a, 8 hex chars). */
export function rulesetHash(text: string): string {
  let h = 0x811c9dc5;
  const normalized = text.replace(/\r\n/g, '\n').trim();
  for (let i = 0; i < normalized.length; i++) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function rulesetMarker(ruleset: RulesetPreset): string {
  return `<!-- localcode-ruleset: ${ruleset.id}@${rulesetHash(ruleset.ruleset)} -->`;
}

const MARKER_RE = /<!--\s*localcode-ruleset:\s*([^@\s]+)@([0-9a-f]{8})\s*-->/;

export type RulesetSyncStatus = 'synced' | 'outdated' | 'never';

/** Compares the marker in the repo's AGENTS.md (or null when missing) with the chosen ruleset. */
export function rulesetSyncStatus(agentsMd: string | null | undefined, ruleset: RulesetPreset): RulesetSyncStatus {
  const match = agentsMd ? MARKER_RE.exec(agentsMd) : null;
  if (!match) return 'never';
  return match[1] === ruleset.id && match[2] === rulesetHash(ruleset.ruleset) ? 'synced' : 'outdated';
}

/**
 * One-time cleanup prompt for older repos that have hand-written standard rules
 * duplicated outside AgenticDeck's managed `<!-- local_code:... -->` blocks.
 */
export function buildLegacyRulesCleanupPrompt(duplicateHeadings: string[], hasLegacyMarker = false): string {
  const headingsList =
    duplicateHeadings.length > 0
      ? duplicateHeadings.map((h) => `- \`## ${h}\``).join('\n')
      : '- (any standard sections that repeat the managed blocks)';
  const markerNote = hasLegacyMarker
    ? '\n- Also remove the obsolete `<!-- localcode-ruleset: ... -->` header comment if it is only left over from the old prompt sync.'
    : '';
  return `This repository now uses AgenticDeck's managed ruleset blocks in \`AGENTS.md\`. Perform a safe, one-time cleanup of duplicated hand-written rules outside those managed blocks. Reply in the language I write in.

## Phase 1: inspect and propose (change nothing yet)
1. Run the repo's start-of-chat git check and report it in one line.
2. Read \`AGENTS.md\` and compare text outside \`<!-- local_code:<id>:start ... -->\` ... \`<!-- local_code:<id>:end -->\` against the managed blocks.
3. Focus on these headings that appear to duplicate standard managed sections:
${headingsList}${markerNote}
4. Keep EVERY rule, note, command, machine table, convention, or exception that is specific to this repository. Never edit or delete anything inside the managed blocks.
5. Show me a short summary (and exact lines to delete or move) distinguishing pure duplicates from repo-specific details worth keeping outside the managed blocks.
6. Stop and wait for my approval.

## Phase 2: apply after I approve
1. Remove only the approved duplicated hand-written text (and leave all repo-specific text intact).
2. Confirm no managed block markers were broken or modified.
3. Summarize what was removed and what repo-specific text was preserved.`;
}

/** Prompt that brings an existing repo's agent rules in line with a ruleset. */
export function buildRulesetSyncPrompt(ruleset: RulesetPreset): string {
  const marker = rulesetMarker(ruleset);
  return `Sync this repository's agent rules with my project ruleset "${ruleset.name}" (below). This repo already exists: don't plan a new architecture and don't recreate files from scratch. Reply in the language I write in.

## Phase 1: compare, change nothing
1. Run the repo's start-of-chat check (git fetch, status, ahead/behind) and report it in one line.
2. Read the repo's agent files: \`AGENTS.md\`, \`CLAUDE.md\`, \`GLOSSARY.md\`, \`.claude/settings.json\` and any other file the ruleset says a repo should have. Search large files instead of printing them whole.
3. Take only the general working rules from the ruleset (workflow, quota/context saving, testing, organisation, feature map, settings). Skip its "new project" parts: the project questionnaire, architecture planning and first-version steps. Include any one-time conversion of existing files the ruleset describes, if this repo still needs it.
4. Give me one short table: rule, status (missing / outdated / conflicts / already covered), the change you propose, and the file.
5. Keep everything specific to this repo: its stack, commands, machines, builds, releases and any rule it deliberately does differently. If a ruleset rule conflicts with one of them, flag it in the table; never overwrite it silently.
6. Stop and wait for my approval.

## Phase 2: apply, after I approve
1. Make the approved changes with small edits in the repo's existing structure and wording style.
2. Put this marker on the first line of \`AGENTS.md\` (replace an older \`localcode-ruleset\` marker if there is one): \`${marker}\`
3. Commit with a clear message following the repo's own branch and commit rules, and say what changed.

# RULESET "${ruleset.name}"

${ruleset.ruleset}`;
}
