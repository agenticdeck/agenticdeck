import { describe, expect, it } from 'vitest';
import {
  BUILTIN_RULESET_ID,
  buildRulesetSyncPrompt,
  builtinRuleset,
  isBuiltinRulesetEdited,
  listRulesets,
  rulesetForWorkspace,
  rulesetHash,
  rulesetMarker,
  rulesetsToStore,
  rulesetSyncStatus,
  SHIPPED_BUILTIN_HASHES,
  withWorkspaceRuleset,
} from '../src/utils/rulesets';

const mine = { id: 'mine', name: 'Mine', ruleset: 'my rules' };

describe('listRulesets / rulesetsToStore', () => {
  it('always lists the built-in first, using a stored edited copy when present', () => {
    expect(listRulesets({ rulesetPresets: [mine] }).map((p) => p.id)).toEqual([BUILTIN_RULESET_ID, 'mine']);
    const edited = { id: BUILTIN_RULESET_ID, name: 'x', ruleset: 'edited' };
    const list = listRulesets({ rulesetPresets: [edited] });
    expect(list[0].ruleset).toBe('edited');
    expect(list[0].name).toBe(builtinRuleset().name);
    expect(isBuiltinRulesetEdited(list)).toBe(true);
  });

  it('does not store an unedited built-in, so it keeps following app updates', () => {
    expect(rulesetsToStore([builtinRuleset(), { ...mine, name: '  ' }])).toEqual([
      { ...mine, name: 'Untitled ruleset' },
    ]);
  });

  it('has the current built-in hash last in SHIPPED_BUILTIN_HASHES (append it when the text changes)', () => {
    expect(SHIPPED_BUILTIN_HASHES.at(-1)).toBe(rulesetHash(builtinRuleset().ruleset));
  });

  it('keeps the built-in ruleset language-neutral for a global audience', () => {
    const text = builtinRuleset().ruleset;
    expect(text).toContain('Reply in the language I write in');
    expect(text).not.toMatch(/portuguese|brazil/i);
  });

  it('treats a stored old shipped text as unedited, so it follows app updates again', () => {
    // Old texts aren't kept in the repo, so register a fake one by its hash
    const old = { id: BUILTIN_RULESET_ID, name: 'x', ruleset: 'an old shipped text' };
    (SHIPPED_BUILTIN_HASHES as string[]).unshift(rulesetHash(old.ruleset));
    try {
      expect(listRulesets({ rulesetPresets: [old] })[0].ruleset).toBe(builtinRuleset().ruleset);
      expect(isBuiltinRulesetEdited([old])).toBe(false);
      expect(rulesetsToStore([old])).toEqual([]);
    } finally {
      (SHIPPED_BUILTIN_HASHES as string[]).shift();
    }
  });
});

describe('rulesetForWorkspace', () => {
  const settings = {
    rulesetPresets: [mine],
    defaultRulesetPresetId: 'mine',
    workspaceRulesetIds: { w1: BUILTIN_RULESET_ID, w2: 'deleted' },
  };

  it('uses the repo override, else the default', () => {
    expect(rulesetForWorkspace(settings, 'w1')).toMatchObject({ ruleset: { id: BUILTIN_RULESET_ID }, overridden: true });
    expect(rulesetForWorkspace(settings, 'w3')).toMatchObject({ ruleset: { id: 'mine' }, overridden: false });
    expect(rulesetForWorkspace(settings, 'w2')).toMatchObject({ ruleset: { id: 'mine' }, overridden: false });
  });

  it('sets and clears overrides without touching other repos', () => {
    expect(withWorkspaceRuleset({ w1: 'a' }, 'w2', 'b')).toEqual({ w1: 'a', w2: 'b' });
    expect(withWorkspaceRuleset({ w1: 'a', w2: 'b' }, 'w2', null)).toEqual({ w1: 'a' });
  });
});

describe('sync marker', () => {
  it('reports never / synced / outdated from AGENTS.md', () => {
    expect(rulesetSyncStatus(null, mine)).toBe('never');
    expect(rulesetSyncStatus('# Agent instructions', mine)).toBe('never');
    expect(rulesetSyncStatus(`${rulesetMarker(mine)}\n# Agent instructions`, mine)).toBe('synced');
    expect(rulesetSyncStatus(rulesetMarker(mine), { ...mine, ruleset: 'my rules, plus one' })).toBe('outdated');
    expect(rulesetSyncStatus(rulesetMarker(mine), builtinRuleset())).toBe('outdated');
  });

  it('ignores line-ending and edge whitespace differences', () => {
    expect(rulesetSyncStatus(rulesetMarker({ ...mine, ruleset: 'a\r\nb\n' }), { ...mine, ruleset: 'a\nb' })).toBe(
      'synced'
    );
  });

  it('puts the marker and the full ruleset in the sync prompt', () => {
    const prompt = buildRulesetSyncPrompt(mine);
    expect(prompt).toContain(rulesetMarker(mine));
    expect(prompt).toContain('Stop and wait for my approval');
    expect(prompt.endsWith('my rules')).toBe(true);
  });
});
