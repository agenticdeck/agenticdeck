import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_RULESET_ID, RULESET_CONFIG_FILE } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { buildSimpleUnifiedDiff } from '../src/runtime/ruleset-sync.js';

let daemon: RunningDaemon | null = null;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'localcode-ruleset-api-'));
  tempDirs.push(dir);
  return dir;
}

async function setupDaemonWithWorkspace(dir: string) {
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const ws = daemon.db.createOrOpenWorkspace(dir, 'test-repo');
  return { daemon, ws };
}

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('buildSimpleUnifiedDiff', () => {
  it('formats create and update diffs cleanly', () => {
    const created = buildSimpleUnifiedDiff('CLAUDE.md', null, '# Title\n\n@AGENTS.md\n');
    expect(created).toContain('--- /dev/null');
    expect(created).toContain('+++ b/CLAUDE.md');
    expect(created).toContain('@@ -0,0 +1,3 @@');
    expect(created).toContain('+@AGENTS.md');

    const updated = buildSimpleUnifiedDiff('a.txt', 'one\ntwo\nthree\n', 'one\nTWO\nthree\n');
    expect(updated).toContain('--- a/a.txt');
    expect(updated).toContain('+++ b/a.txt');
    expect(updated).toContain('-two');
    expect(updated).toContain('+TWO');
  });
});

describe('managed ruleset daemon endpoints', () => {
  it('returns 404 for unknown workspaces', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const planRes = await fetch(`${daemon.url}/api/workspaces/missing/ruleset/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(planRes.status).toBe(404);

    const applyRes = await fetch(`${daemon.url}/api/workspaces/missing/ruleset/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(applyRes.status).toBe(404);
  });

  it('plans and applies managed rules in an empty repo idempotently', async () => {
    const dir = await makeTempDir();
    const { daemon: d, ws } = await setupDaemonWithWorkspace(dir);

    const planRes = await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          branches: { work: 'dev', main: 'main' },
          languages: { chat: 'French', code: 'English' },
          commands: { check: 'pnpm check' },
        },
      }),
    });
    expect(planRes.status).toBe(200);
    const plan = await planRes.json();
    expect(plan.mode).toBe('managed');
    expect(plan.isEmptyRepo).toBe(true);
    expect(plan.hasConfigFile).toBe(false);
    expect(plan.turnRunning).toBe(false);
    expect(plan.hasChanges).toBe(true);
    expect(plan.files.every((f: { action: string; diff: string | null }) => f.action === 'create' && f.diff)).toBe(true);

    const applyRes = await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: plan.config,
        snapshots: plan.snapshots,
      }),
    });
    expect(applyRes.status).toBe(200);
    const applied = await applyRes.json();
    expect(applied.ok).toBe(true);
    expect(applied.writtenFiles).toContain(RULESET_CONFIG_FILE);
    expect(applied.writtenFiles).toContain('AGENTS.md');
    expect(applied.writtenFiles).toContain('CLAUDE.md');
    expect(applied.writtenFiles).toContain('.claude/settings.json');
    expect(applied.writtenFiles).toContain('GLOSSARY.md');
    expect(applied.isEmptyRepo).toBe(true);

    // Re-planning should now be completely clean and idempotent
    const secondPlan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    expect(secondPlan.hasConfigFile).toBe(true);
    expect(secondPlan.hasChanges).toBe(false);
    expect(secondPlan.blocks.every((b: { state: string }) => b.state === 'current')).toBe(true);
  });

  it('respects per-block keep vs replace choices for locally edited blocks', async () => {
    const dir = await makeTempDir();
    const { daemon: d, ws } = await setupDaemonWithWorkspace(dir);

    const initialPlan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshots: initialPlan.snapshots }),
    });

    // Locally edit the doing-a-change block
    const agentsPath = path.join(dir, 'AGENTS.md');
    const agentsRaw = await fs.readFile(agentsPath, 'utf8');
    const edited = agentsRaw.replace(
      'Before a non-trivial change, state what "done" means',
      'CUSTOM LOCAL RULE: always write a spec first'
    );
    await fs.writeFile(agentsPath, edited, 'utf8');

    const editedPlan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    const block = editedPlan.blocks.find((b: { id: string }) => b.id === 'doing-a-change');
    expect(block.state).toBe('edited-locally');
    expect(block.action).toBe('skip-local-edit');
    expect(block.diff).toContain('-- CUSTOM LOCAL RULE');

    // Applying without replace choice keeps the local edit
    const keepRes = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshots: editedPlan.snapshots }),
      })
    ).json();
    expect(keepRes.ok).toBe(true);
    expect(keepRes.skippedBlocks).toContain('doing-a-change');
    expect(await fs.readFile(agentsPath, 'utf8')).toContain('CUSTOM LOCAL RULE');

    // Planning & applying with blockChoices replace overwrites only that block
    const replacePlan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockChoices: { 'doing-a-change': 'replace' } }),
      })
    ).json();
    const replaceBlock = replacePlan.blocks.find((b: { id: string }) => b.id === 'doing-a-change');
    expect(replaceBlock.state).toBe('edited-locally');
    expect(replaceBlock.action).toBe('update');
    expect(replacePlan.hasChanges).toBe(true);

    const replaceRes = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blockChoices: { 'doing-a-change': 'replace' },
          snapshots: replacePlan.snapshots,
        }),
      })
    ).json();
    expect(replaceRes.ok).toBe(true);
    expect(replaceRes.skippedBlocks).not.toContain('doing-a-change');
    expect(replaceRes.writtenFiles).toContain('AGENTS.md');
    expect(await fs.readFile(agentsPath, 'utf8')).not.toContain('CUSTOM LOCAL RULE');
  });

  it('refuses apply with 409 when snapshots are stale or a turn is running in that folder', async () => {
    const dir = await makeTempDir();
    const { daemon: d, ws } = await setupDaemonWithWorkspace(dir);

    const plan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();

    // Modify disk after plan
    await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Changed externally\n', 'utf8');
    const staleRes = await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshots: plan.snapshots }),
    });
    expect(staleRes.status).toBe(409);
    const staleData = await staleRes.json();
    expect(staleData.ok).toBe(false);
    expect(staleData.postReason).toBe('files-changed');
    expect(staleData.changedFiles).toContain('AGENTS.md');

    // Simulate a running turn in this workspace folder
    const session = d.db.createSession({ workspaceId: ws.id, title: 'Active turn', backend: 'lmstudio' });
    d.sessions.turnFiles.begin(dir, session.id, 'turn-1');
    try {
      const busyPlan = await (
        await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json();
      expect(busyPlan.turnRunning).toBe(true);

      const busyApply = await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshots: busyPlan.snapshots }),
      });
      expect(busyApply.status).toBe(409);
      const busyData = await busyApply.json();
      expect(busyData.ok).toBe(false);
      expect(busyData.postReason).toBe('turn-running');
    } finally {
      d.sessions.turnFiles.end('turn-1');
    }
  });

  it('detects legacy duplicated hand-written rules and keeps prompt mode for custom rulesets', async () => {
    const dir = await makeTempDir();
    await fs.writeFile(path.join(dir, 'package.json'), '{"name":"existing"}\n', 'utf8');
    await fs.writeFile(
      path.join(dir, 'AGENTS.md'),
      `<!-- localcode-ruleset: ${BUILTIN_RULESET_ID}@01234567 -->\n# Agent instructions\n\n## Branch workflow\n\nHand-written.\n\n## Saving quota and context\n\nAlso hand-written.\n`,
      'utf8'
    );
    const { daemon: d, ws } = await setupDaemonWithWorkspace(dir);

    const managedPlan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    expect(managedPlan.isEmptyRepo).toBe(false);
    expect(managedPlan.legacyDuplicateRules.hasDuplicates).toBe(true);
    expect(managedPlan.legacyDuplicateRules.hasLegacyMarker).toBe(true);
    expect(managedPlan.legacyDuplicateRules.headings).toEqual([
      'Branch workflow',
      'Saving quota and context',
    ]);

    // Custom ruleset stays in prompt mode
    d.db.updateSettings({
      rulesetPresets: [{ id: 'custom', name: 'Custom', ruleset: 'custom rules' }],
      workspaceRulesetIds: { [ws.id]: 'custom' },
    });
    const customPlan = await (
      await fetch(`${d.url}/api/workspaces/${ws.id}/ruleset/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    expect(customPlan.mode).toBe('prompt');
    expect(customPlan.rulesetId).toBe('custom');
    expect(customPlan.hasChanges).toBe(false);
    expect(customPlan.legacySyncStatus).toBe('outdated');
  });
});
