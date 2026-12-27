import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_RULESET_ID, DEFAULT_SETTINGS, normalizeRulesetSettings } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

describe('normalizeRulesetSettings', () => {
  it('drops malformed and duplicate rulesets and dangling ids', () => {
    const result = normalizeRulesetSettings({
      ...DEFAULT_SETTINGS,
      rulesetPresets: [
        { id: 'a', name: 'A', ruleset: 'rules A' },
        { id: 'a', name: 'A again', ruleset: 'dup' },
        { id: 'bad', name: 'no text' } as never,
      ],
      defaultRulesetPresetId: 'gone',
      workspaceRulesetIds: { w1: 'a', w2: 'gone', w3: BUILTIN_RULESET_ID },
    });
    expect(result.rulesetPresets).toEqual([{ id: 'a', name: 'A', ruleset: 'rules A' }]);
    expect(result.defaultRulesetPresetId).toBe(BUILTIN_RULESET_ID);
    expect(result.workspaceRulesetIds).toEqual({ w1: 'a', w3: BUILTIN_RULESET_ID });
  });

  it('fills defaults for settings stored before rulesets existed', () => {
    const old = { ...DEFAULT_SETTINGS } as Partial<typeof DEFAULT_SETTINGS>;
    delete old.rulesetPresets;
    delete old.defaultRulesetPresetId;
    delete old.workspaceRulesetIds;
    const result = normalizeRulesetSettings(old as typeof DEFAULT_SETTINGS);
    expect(result.rulesetPresets).toEqual([]);
    expect(result.defaultRulesetPresetId).toBe(BUILTIN_RULESET_ID);
    expect(result.workspaceRulesetIds).toEqual({});
  });
});

describe('ruleset settings API', () => {
  it('stores rulesets, the default and per-repo overrides', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const put = (body: unknown) =>
      fetch(`${daemon!.url}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json());

    const initial = await (await fetch(`${daemon.url}/api/settings`)).json();
    expect(initial.defaultRulesetPresetId).toBe(BUILTIN_RULESET_ID);

    await put({
      rulesetPresets: [{ id: 'mine', name: 'Mine', ruleset: 'my rules' }],
      defaultRulesetPresetId: 'mine',
    });
    const withOverride = await put({ workspaceRulesetIds: { w1: BUILTIN_RULESET_ID } });
    expect(withOverride.defaultRulesetPresetId).toBe('mine');
    expect(withOverride.workspaceRulesetIds).toEqual({ w1: BUILTIN_RULESET_ID });

    // Deleting the default ruleset falls back to the built-in one
    const afterDelete = await put({ rulesetPresets: [] });
    expect(afterDelete.defaultRulesetPresetId).toBe(BUILTIN_RULESET_ID);
  });
});
