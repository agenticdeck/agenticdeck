import type { CliModelOption, ModelInfo, ModelTier, SessionBackend, ThinkingMode } from '../types/index.js';
import { parseEffortValue } from './job-blocks.js';

export type { ModelTier };
export type ModelFamily = 'claude' | 'google' | 'openai' | 'generic';

export interface ModelClassification {
  family: ModelFamily;
  tier: ModelTier | null;
  embeddedEffort: ThinkingMode | null;
}

export interface AvailableChainModels {
  claudeModels?: CliModelOption[];
  antigravityModels?: CliModelOption[];
  codexModels?: CliModelOption[];
  localModels?: ModelInfo[];
}

export interface JobProposalTargetSettings {
  backend: SessionBackend;
  modelId: string | null;
  claudeModel: string | null;
  antigravityModel: string | null;
  codexModel: string | null;
  thinkingMode: ThinkingMode;
}

export interface JobProposalHint {
  proposedModel?: string | null;
  proposedEffort?: ThinkingMode | null;
}

const EFFORT_SUFFIX = /(?:[-_\s]+|\()(\b(?:x-?high|extra[\s-]+high|high|medium|med|low|none|max)\b)\)?\s*$/i;

/** Classifies a model name or tier hint into its provider family, capability tier and any embedded effort. */
export function classifyModel(raw: string): ModelClassification {
  const s = raw.trim().toLowerCase();
  if (!s) return { family: 'generic', tier: null, embeddedEffort: null };

  const suffix = EFFORT_SUFFIX.exec(s);
  const embeddedEffort = suffix ? parseEffortValue(suffix[1]!) : null;
  // Strip trailing effort suffix so "gemini-4-hydrogen-high" isn't misclassified as tier "high"
  const base = suffix ? s.slice(0, suffix.index).trim() : s;

  let family: ModelFamily = 'generic';
  if (/\b(?:claude|opus|sonnet|haiku|fable)\b/.test(base)) {
    family = 'claude';
  } else if (/\b(?:gemini|antigravity|neon|carbon|argon|helium|hydrogen|orchestrator|flash|ultra)\b/.test(base)) {
    family = 'google';
  } else if (/\b(?:gpt|codex|o1|o3|o4)\b/.test(base)) {
    family = 'openai';
  }

  let tier: ModelTier | null = null;
  // Check low tier first so "flash-lite", "gpt-4o-mini", "nano" aren't matched as medium/high
  if (
    /\b(?:haiku|flash[\s-]?lite|hydrogen|nano|mini|lite|low|fast|light|lightweight|cheap|cheapest|small|quick|simple|tiny)\b/.test(
      base
    )
  ) {
    tier = 'low';
  } else if (
    /\b(?:fable|opus|neon|carbon|argon|ultra|orchestrator|o1|o3|gpt-?5|gpt-?4\.5|flagship|strong|strongest|best|heavy|high|top|max|large|xl|complex)\b/.test(
      base
    ) ||
    (/\bpro\b/.test(base) && !/\bflash\b/.test(base))
  ) {
    tier = 'high';
  } else if (
    /\b(?:sonnet|helium|flash|gpt-?4o|gpt-?4\.1|gpt-?4|medium|med|mid|balanced|standard|normal|moderate|default)\b/.test(
      base
    )
  ) {
    tier = 'medium';
  }

  return { family, tier, embeddedEffort };
}

function effortPreference(effort: ThinkingMode): Array<ThinkingMode | 'none_suffix'> {
  switch (effort) {
    case 'none':
    case 'low':
      return ['low', 'none', 'none_suffix', 'medium', 'high', 'xhigh'];
    case 'high':
      return ['high', 'none_suffix', 'xhigh', 'medium', 'low'];
    case 'xhigh':
    case 'max':
      return ['xhigh', 'high', 'none_suffix', 'medium', 'low'];
    case 'medium':
    case 'default':
    default:
      return ['medium', 'none_suffix', 'high', 'low', 'xhigh'];
  }
}

function optionEffort(opt: CliModelOption): ThinkingMode | 'none_suffix' {
  const fromId = classifyModel(opt.id).embeddedEffort;
  if (fromId) return fromId;
  const fromLabel = classifyModel(opt.label).embeddedEffort;
  return fromLabel ?? 'none_suffix';
}

function pickByEffort(candidates: CliModelOption[], effort: ThinkingMode): CliModelOption | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const order = effortPreference(effort);
  for (const target of order) {
    const hit = candidates.find((m) => optionEffort(m) === target);
    if (hit) return hit;
  }
  return candidates[0]!;
}

function resolveClaudeModel(proposedModel: string, claudeModels: CliModelOption[]): string | null {
  const norm = proposedModel.trim().toLowerCase();
  const exact = claudeModels.find((m) => m.id.toLowerCase() === norm || m.label.toLowerCase() === norm);
  if (exact) return exact.id;

  const { family, tier } = classifyModel(proposedModel);
  let alias: string | null = null;
  if (family === 'claude') {
    if (/\bfable\b/.test(norm)) alias = 'fable';
    else if (/\bopus\b/.test(norm)) alias = 'opus';
    else if (/\bsonnet\b/.test(norm)) alias = 'sonnet';
    else if (/\bhaiku\b/.test(norm)) alias = 'haiku';
  }
  if (!alias && tier) {
    alias = tier === 'high' ? 'opus' : tier === 'medium' ? 'sonnet' : 'haiku';
  }
  if (!alias) return null;
  const match = claudeModels.find((m) => m.id.toLowerCase() === alias);
  return match ? match.id : alias;
}

function isGoogleOption(opt: CliModelOption): boolean {
  const text = `${opt.id} ${opt.label}`.toLowerCase();
  if (/\bclaude\b|\bopus\b|\bsonnet\b|\bhaiku\b|\bfable\b/.test(text)) return false;
  return classifyModel(text).family === 'google' || text.startsWith('gemini');
}

function isOrchestratorOption(opt: CliModelOption): boolean {
  return /\borchestrator\b/i.test(`${opt.id} ${opt.label}`);
}

function resolveAntigravityModel(
  proposedModel: string,
  effort: ThinkingMode,
  antigravityModels: CliModelOption[]
): string | null {
  if (antigravityModels.length === 0) return null;

  const norm = proposedModel.trim().toLowerCase();
  const info = classifyModel(proposedModel);
  const effectiveEffort: ThinkingMode = effort !== 'default' ? effort : (info.embeddedEffort ?? 'medium');

  const googleAll = antigravityModels.filter(isGoogleOption);
  const googleMain = googleAll.filter((m) => !isOrchestratorOption(m));
  const pool = googleMain.length > 0 ? googleMain : googleAll.length > 0 ? googleAll : antigravityModels;

  // Direct match when the proposal already names a Google/Antigravity model
  if (info.family === 'google') {
    const exact = antigravityModels.find((m) => m.id.toLowerCase() === norm || m.label.toLowerCase() === norm);
    if (exact && (effort === 'default' || optionEffort(exact) === effectiveEffort)) {
      return exact.id;
    }
    const subFamilies: Array<{ test: RegExp; filter: (m: CliModelOption) => boolean }> = [
      { test: /\borchestrator\b/, filter: (m) => isOrchestratorOption(m) },
      { test: /\bneon\b/, filter: (m) => /\bneon\b/i.test(`${m.id} ${m.label}`) && !isOrchestratorOption(m) },
      { test: /\bcarbon\b/, filter: (m) => /\bcarbon\b/i.test(`${m.id} ${m.label}`) && !isOrchestratorOption(m) },
      { test: /\bhelium\b/, filter: (m) => /\bhelium\b/i.test(`${m.id} ${m.label}`) },
      { test: /\bhydrogen\b/, filter: (m) => /\bhydrogen\b/i.test(`${m.id} ${m.label}`) },
      { test: /\bflash[\s-]?lite\b/, filter: (m) => /\bflash[\s-]?lite\b/i.test(`${m.id} ${m.label}`) },
      {
        test: /\bflash\b/,
        filter: (m) => /\bflash\b/i.test(`${m.id} ${m.label}`) && !/\blite\b/i.test(`${m.id} ${m.label}`),
      },
      {
        test: /\bpro\b/,
        filter: (m) => /\bpro\b/i.test(`${m.id} ${m.label}`) && !isOrchestratorOption(m),
      },
    ];
    for (const sf of subFamilies) {
      if (!sf.test.test(norm)) continue;
      const matches = (sf.test.source.includes('orchestrator') ? googleAll : pool).filter(sf.filter);
      const picked = pickByEffort(matches, effectiveEffort);
      if (picked) return picked.id;
    }
    // Generic match for newly released Google codenames not yet in subFamilies (e.g. "Gemini Titanium")
    const strippedNorm = norm.replace(EFFORT_SUFFIX, '').replace(/[-_]+/g, ' ').trim();
    if (strippedNorm && strippedNorm !== 'gemini' && strippedNorm !== 'antigravity') {
      const genericMatches = pool.filter((m) => {
        const labelBase = m.label.toLowerCase().replace(EFFORT_SUFFIX, '').replace(/[-_]+/g, ' ').trim();
        const idBase = m.id.toLowerCase().replace(EFFORT_SUFFIX, '').replace(/[-_]+/g, ' ').trim();
        return labelBase === strippedNorm || idBase === strippedNorm;
      });
      const picked = pickByEffort(genericMatches, effectiveEffort);
      if (picked) return picked.id;
    }
  }

  // Tier-based mapping into Google models (preferring online-verified tier/preferred metadata,
  // with local fallback e.g. Opus -> Gemini Neon / Pro, Sonnet -> Helium / Flash, Haiku -> Hydrogen / Flash Lite)
  if (!info.tier) return null;

  const optionTier = (m: CliModelOption): ModelTier | null =>
    m.tier ?? classifyModel(m.id).tier ?? classifyModel(m.label).tier;
  const byTier = (tier: ModelTier) => pool.filter((m) => optionTier(m) === tier);

  const tierOrder: ModelTier[] =
    info.tier === 'high' ? ['high', 'medium', 'low'] : info.tier === 'medium' ? ['medium', 'high', 'low'] : ['low', 'medium', 'high'];

  for (const tier of tierOrder) {
    let candidates = byTier(tier);
    if (candidates.length === 0) continue;
    // Prefer the online-verified default for this tier when available (stays current as new models ship)
    const verifiedPreferred = candidates.filter((m) => m.preferred);
    if (verifiedPreferred.length > 0) {
      candidates = verifiedPreferred;
    } else if (tier === 'high') {
      // Offline fallback: prefer Neon (default flagship, faster & cheaper than Carbon) over Carbon/Argon
      const preferred = candidates.filter((m) => /\b(?:neon|pro)\b/i.test(`${m.id} ${m.label}`));
      if (preferred.length > 0) candidates = preferred;
    } else if (tier === 'medium') {
      // Offline fallback: prefer Helium / Flash as the primary mid-tier model
      const preferred = candidates.filter((m) => /\b(?:helium|flash)\b/i.test(`${m.id} ${m.label}`));
      if (preferred.length > 0) candidates = preferred;
    }
    const picked = pickByEffort(candidates, effectiveEffort);
    if (picked) return picked.id;
  }

  return pickByEffort(pool, effectiveEffort)?.id ?? null;
}

/**
 * Codex's catalog lists the flagship first; `terra` is the balanced line and
 * `luna` / `mini` / `nano` the light ones.
 */
function resolveCodexModel(proposedModel: string, codexModels: CliModelOption[]): string | null {
  const norm = proposedModel.trim().toLowerCase();
  const exact = codexModels.find((m) => m.id.toLowerCase() === norm || m.label.toLowerCase() === norm);
  if (exact) return exact.id;
  const { tier } = classifyModel(proposedModel);
  if (!tier) return null;
  const wanted = tier === 'medium' ? /terra/i : tier === 'low' ? /luna|mini|nano/i : null;
  return ((wanted && codexModels.find((m) => wanted.test(m.id))) || codexModels[0])?.id ?? null;
}

function resolveLocalModel(proposedModel: string, localModels: ModelInfo[]): string | null {
  if (localModels.length === 0) return null;
  const norm = proposedModel.trim().toLowerCase();
  const exact = localModels.find((m) => m.id.toLowerCase() === norm);
  if (exact) return exact.id;
  // Don't fuzzy-match cloud model names or generic tier words onto arbitrary local GGUF names
  const { family, tier } = classifyModel(proposedModel);
  if (family === 'claude' || family === 'google' || family === 'openai' || (family === 'generic' && tier !== null)) {
    return null;
  }
  const sub = localModels.find((m) => m.id.toLowerCase().includes(norm));
  return sub ? sub.id : null;
}

/**
 * Switches an Antigravity model ID that embeds an effort suffix (e.g. `gemini-4-neon-high`
 * or `claude-opus-5-5-high`) to the sibling variant matching `effort`. Returns `null` when
 * the model has no effort-suffixed variants or `effort` is `default`.
 */
export function resolveAntigravityEffortVariant(
  modelId: string | null | undefined,
  effort: ThinkingMode,
  antigravityModels: CliModelOption[]
): string | null {
  const trimmed = modelId?.trim();
  if (!trimmed || effort === 'default' || antigravityModels.length === 0) return null;
  const stripSuffix = (id: string) => {
    const s = id.trim().toLowerCase();
    const m = EFFORT_SUFFIX.exec(s);
    return m ? s.slice(0, m.index).trim() : s;
  };
  const base = stripSuffix(trimmed);
  const siblings = antigravityModels.filter(
    (m) => optionEffort(m) !== 'none_suffix' && stripSuffix(m.id) === base
  );
  if (siblings.length === 0) return null;
  return pickByEffort(siblings, effort)?.id ?? null;
}

/**
 * Resolves a job's proposed model name (or tier) to the matching model ID for the target backend.
 * For example, a Claude "Opus" proposal running on Antigravity maps to the flagship Google model
 * matching the requested effort level.
 */
export function resolveModelForBackend(options: {
  backend: SessionBackend;
  proposedModel: string | null | undefined;
  effort: ThinkingMode;
  claudeModels?: CliModelOption[];
  antigravityModels?: CliModelOption[];
  codexModels?: CliModelOption[];
  localModels?: ModelInfo[];
}): string | null {
  const proposed = options.proposedModel?.trim();
  if (!proposed) return null;
  switch (options.backend) {
    case 'claude-code':
      return resolveClaudeModel(proposed, options.claudeModels ?? []);
    case 'antigravity':
      return resolveAntigravityModel(proposed, options.effort, options.antigravityModels ?? []);
    case 'codex':
      return resolveCodexModel(proposed, options.codexModels ?? []);
    case 'lmstudio':
      return resolveLocalModel(proposed, options.localModels ?? []);
  }
}

/**
 * Applies a job's proposed model and effort to base backend settings using the available model
 * lists. Shared by the web "Run as chain" dialog and the daemon's hands-off plan runner so both
 * map proposed models and efforts identically.
 */
export function resolveJobProposalSettings<T extends JobProposalTargetSettings>(
  settings: T,
  proposal: JobProposalHint,
  available?: AvailableChainModels
): T {
  const thinkingMode = proposal.proposedEffort ?? settings.thinkingMode;
  if (!proposal.proposedModel) {
    if (settings.backend === 'antigravity' && settings.antigravityModel && thinkingMode !== 'default') {
      const variant = resolveAntigravityEffortVariant(
        settings.antigravityModel,
        thinkingMode,
        available?.antigravityModels ?? []
      );
      if (variant) {
        return { ...settings, thinkingMode, antigravityModel: variant };
      }
    }
    return thinkingMode === settings.thinkingMode ? settings : { ...settings, thinkingMode };
  }
  const resolved = resolveModelForBackend({
    backend: settings.backend,
    proposedModel: proposal.proposedModel,
    effort: thinkingMode,
    claudeModels: available?.claudeModels,
    antigravityModels: available?.antigravityModels,
    codexModels: available?.codexModels,
    localModels: available?.localModels,
  });
  if (!resolved) {
    return thinkingMode === settings.thinkingMode ? settings : { ...settings, thinkingMode };
  }
  if (settings.backend === 'claude-code') return { ...settings, thinkingMode, claudeModel: resolved };
  if (settings.backend === 'antigravity') return { ...settings, thinkingMode, antigravityModel: resolved };
  if (settings.backend === 'codex') return { ...settings, thinkingMode, codexModel: resolved };
  return { ...settings, thinkingMode, modelId: resolved };
}
