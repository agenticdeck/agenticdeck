import type { AppSettings, RulesetPreset } from '../types/index.js';
import { BUILTIN_RULESET_ID } from './ruleset-sections.js';

export { BUILTIN_RULESET_ID };

/**
 * Drops malformed ruleset presets, falls back to the built-in ruleset when the default
 * points at a deleted one, and removes per-repo overrides that point at deleted rulesets.
 */
export function normalizeRulesetSettings<T extends AppSettings>(settings: T): T {
  const stored = Array.isArray(settings.rulesetPresets) ? settings.rulesetPresets : [];
  const seen = new Set<string>();
  const presets = stored.filter((p): p is RulesetPreset => {
    if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || typeof p.ruleset !== 'string') return false;
    if (!p.id || seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
  const exists = (id: unknown): id is string => id === BUILTIN_RULESET_ID || (typeof id === 'string' && seen.has(id));
  const defaultId = exists(settings.defaultRulesetPresetId) ? settings.defaultRulesetPresetId : BUILTIN_RULESET_ID;
  const overrides: Record<string, string> = {};
  const raw = settings.workspaceRulesetIds;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [workspaceId, rulesetId] of Object.entries(raw)) {
      if (exists(rulesetId)) overrides[workspaceId] = rulesetId;
    }
  }
  return { ...settings, rulesetPresets: presets, defaultRulesetPresetId: defaultId, workspaceRulesetIds: overrides };
}
