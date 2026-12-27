import { describe, expect, it, vi } from 'vitest';
import type { RulesetPlanResponse, Session, Workspace } from '../src/types';
import {
  applyManagedRulesetSync,
  loadRulesetSyncTargets,
  startRulesetSync,
} from '../src/utils/ruleset-sync-all';
import { BUILTIN_RULESET_ID, builtinRuleset, rulesetMarker } from '../src/utils/rulesets';

const mine = { id: 'mine', name: 'Mine', ruleset: 'my rules' };
const other = { id: 'other', name: 'Other', ruleset: 'other rules' };
const settings = {
  rulesetPresets: [mine, other],
  defaultRulesetPresetId: 'mine',
  workspaceRulesetIds: { override: 'other' },
};
const ws = (id: string) => ({ id, name: id, path: `/${id}`, createdAt: 0, lastOpenedAt: 0 }) as Workspace;
const agents = (content: string | null) => ({
  files: [{ name: 'AGENTS.md', exists: content !== null, content: content ?? '' }],
});

function makePlan(overrides: Partial<RulesetPlanResponse> = {}): RulesetPlanResponse {
  return {
    workspaceId: 'w',
    cwd: '/w',
    mode: 'managed',
    rulesetId: BUILTIN_RULESET_ID,
    hasConfigFile: true,
    isEmptyRepo: false,
    isGitRepo: true,
    turnRunning: false,
    config: {
      version: 1,
      rulesetId: BUILTIN_RULESET_ID,
      branches: { work: 'work', main: 'main' },
      languages: { chat: 'English', code: 'English', product: '' },
      commands: { check: '', singleTest: '', build: '' },
      enabledSections: [],
      disabledSections: [],
      claudeDenyPaths: [],
    },
    legacyMarker: null,
    legacyDuplicateRules: { hasDuplicates: false, headings: [], hasLegacyMarker: false },
    blocks: [],
    extraBlockIds: [],
    files: [],
    snapshots: [{ path: 'AGENTS.md', exists: true, sha256: 'abc' }],
    hasChanges: false,
    hasConflicts: false,
    summary: {
      blocks: { missing: 0, current: 8, outdated: 0, editedLocally: 0 },
      files: { create: 0, update: 0, unchanged: 5, conflict: 0 },
    },
    ...overrides,
  };
}

describe('loadRulesetSyncTargets', () => {
  it("checks each repo against its own ruleset and survives folders it can't read", async () => {
    const contents: Record<string, string | null> = {
      synced: rulesetMarker(mine),
      outdated: rulesetMarker({ ...mine, ruleset: 'old rules' }),
      never: null,
      override: rulesetMarker(other),
    };
    const targets = await loadRulesetSyncTargets(
      ['synced', 'outdated', 'never', 'override', 'gone'].map(ws),
      settings,
      async (id) => {
        if (id === 'gone') throw new Error('ENOENT');
        return agents(contents[id]);
      }
    );
    expect(targets.map((t) => [t.workspace.id, t.ruleset.id, t.mode, t.status])).toEqual([
      ['synced', 'mine', 'prompt', 'synced'],
      ['outdated', 'mine', 'prompt', 'outdated'],
      ['never', 'mine', 'prompt', 'never'],
      ['override', 'other', 'prompt', 'synced'],
      ['gone', 'mine', 'prompt', 'unreadable'],
    ]);
  });

  it('uses managed plans for built-in repos and prompt checks for custom overrides', async () => {
    const mixedSettings = {
      rulesetPresets: [mine],
      defaultRulesetPresetId: BUILTIN_RULESET_ID,
      workspaceRulesetIds: { customRepo: 'mine' },
    };
    const planManaged = vi.fn(async (id: string) => {
      if (id === 'outdated') return makePlan({ hasChanges: true });
      if (id === 'busy') return makePlan({ turnRunning: true });
      if (id === 'conflict') return makePlan({ hasConflicts: true });
      if (id === 'edited') {
        return makePlan({
          summary: {
            blocks: { missing: 0, current: 7, outdated: 0, editedLocally: 1 },
            files: { create: 0, update: 0, unchanged: 5, conflict: 0 },
          },
        });
      }
      if (id === 'never') {
        return makePlan({
          hasConfigFile: false,
          blocks: [
            {
              id: 'branch-workflow',
              title: 'Branch workflow',
              state: 'missing',
              action: 'insert',
              expectedHash: '11111111',
              storedHash: null,
              actualHash: null,
              diff: null,
              existingBlock: null,
              renderedBlock: '',
            },
          ],
        });
      }
      return makePlan();
    });

    const targets = await loadRulesetSyncTargets(
      ['synced', 'outdated', 'busy', 'conflict', 'edited', 'never', 'customRepo'].map(ws),
      mixedSettings,
      async () => agents(rulesetMarker(mine)),
      planManaged
    );

    expect(targets.map((t) => [t.workspace.id, t.mode, t.status])).toEqual([
      ['synced', 'managed', 'synced'],
      ['outdated', 'managed', 'outdated'],
      ['busy', 'managed', 'busy'],
      ['conflict', 'managed', 'conflict'],
      ['edited', 'managed', 'edited'],
      ['never', 'managed', 'never'],
      ['customRepo', 'prompt', 'synced'],
    ]);
    expect(planManaged).not.toHaveBeenCalledWith('customRepo', expect.anything());
  });
});

describe('applyManagedRulesetSync', () => {
  it('applies managed updates directly with snapshots and no chat creation', async () => {
    const plan = makePlan({ hasChanges: true });
    const api = {
      applyRulesetSync: vi.fn(async () => ({
        ok: true,
        changedFiles: [],
        writtenFiles: ['AGENTS.md', '.localcode/ruleset.json'],
        unchangedFiles: ['CLAUDE.md'],
        skippedBlocks: ['testing' as const],
        conflicts: [],
      })),
    };
    const outcome = await applyManagedRulesetSync(api, {
      workspace: ws('w1'),
      ruleset: builtinRuleset(),
      mode: 'managed',
      status: 'outdated',
      plan,
    });
    expect(api.applyRulesetSync).toHaveBeenCalledWith('w1', {
      rulesetId: BUILTIN_RULESET_ID,
      isBuiltinEdited: false,
      snapshots: plan.snapshots,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toBe('Updated 2 files · 1 local edit kept');
  });

  it('reports busy and stale-file rejections cleanly', async () => {
    const busyOutcome = await applyManagedRulesetSync(
      {
        applyRulesetSync: vi.fn(async () => ({
          ok: false,
          postReason: 'turn-running' as const,
          changedFiles: [],
          writtenFiles: [],
          unchangedFiles: [],
          skippedBlocks: [],
          conflicts: [],
        })),
      },
      { workspace: ws('w1'), ruleset: builtinRuleset(), mode: 'managed', status: 'outdated' }
    );
    expect(busyOutcome.ok).toBe(false);
    expect(busyOutcome.message).toBe('Skipped: turn running');

    const staleOutcome = await applyManagedRulesetSync(
      {
        applyRulesetSync: vi.fn(async () => ({
          ok: false,
          postReason: 'files-changed' as const,
          changedFiles: ['AGENTS.md'],
          writtenFiles: [],
          unchangedFiles: [],
          skippedBlocks: [],
          conflicts: [],
        })),
      },
      { workspace: ws('w1'), ruleset: builtinRuleset(), mode: 'managed', status: 'outdated' }
    );
    expect(staleOutcome.ok).toBe(false);
    expect(staleOutcome.message).toBe('Skipped: files changed');
  });
});

describe('startRulesetSync', () => {
  it("opens a chat in the repo with the source chat's settings and queues the sync prompt", async () => {
    const source = { backend: 'claude-code', claudeModel: 'm', approvalMode: 'ask', thinkingMode: 'high' } as Session;
    const created = { id: 's1', workspaceId: 'w1', modelId: null } as Session;
    const api = {
      createSession: vi.fn(async () => ({ session: created })),
      updateSession: vi.fn(async () => ({ session: { ...created, claudeModel: 'm' } as Session })),
      queueTurn: vi.fn(async () => ({})),
    };
    const onChatCreated = vi.fn();
    await startRulesetSync(
      api,
      { workspace: ws('w1'), ruleset: mine, mode: 'prompt', status: 'outdated' },
      source,
      onChatCreated
    );
    expect(api.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'w1', backend: 'claude-code', approvalMode: 'ask' })
    );
    expect(api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ claudeModel: 'm', thinkingMode: 'high' }));
    expect(onChatCreated).toHaveBeenCalledWith(expect.objectContaining({ claudeModel: 'm' }));
    expect(api.queueTurn).toHaveBeenCalledWith('s1', expect.stringContaining(rulesetMarker(mine)), undefined, undefined, true);
  });
});
