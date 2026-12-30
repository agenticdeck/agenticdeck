import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-onboarding-home-'));
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

const json = { 'Content-Type': 'application/json' };

describe('GET /api/onboarding/status', () => {
  it('returns recommendation, CLI detection shape, and counts without mutating state', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const home = process.env.LOCAL_CODE_HOME!;
    const beforeEntries = await fs.readdir(home);

    const res = await fetch(`${base}/api/onboarding/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      native: {
        engines: unknown[];
        memory: { totalBytes: number; gpuBytes?: number };
        recommendedVariant: string;
        selectedVariant: string;
        localModelCount: number;
      };
      recommendation: {
        model: { id: string; label: string; repo: string; filename: string; approxBytes: number };
        fit: string;
        reason: string;
      };
      providers: {
        claude: { available: boolean };
        antigravity: { available: boolean };
        codex: { available: boolean };
      };
      workspaceCount: number;
      sessionCount: number;
    };

    expect(body.native.engines).toEqual([]);
    expect(body.native.memory.totalBytes).toBeGreaterThan(0);
    expect(typeof body.native.recommendedVariant).toBe('string');
    expect(typeof body.native.selectedVariant).toBe('string');
    expect(typeof body.native.localModelCount).toBe('number');

    expect(body.recommendation.model.repo).toContain('/');
    expect(body.recommendation.model.filename.endsWith('.gguf')).toBe(true);
    expect(['gpu', 'moe-ram', 'dense-ram', 'disk']).toContain(body.recommendation.fit);
    expect(body.recommendation.reason.length).toBeGreaterThan(0);

    expect(typeof body.providers.claude.available).toBe('boolean');
    expect(typeof body.providers.antigravity.available).toBe('boolean');
    expect(typeof body.providers.codex.available).toBe('boolean');

    expect(body.workspaceCount).toBe(0);
    expect(body.sessionCount).toBe(0);

    // Must never create default-workspace, engines, or models on its own.
    const afterEntries = await fs.readdir(home);
    expect(afterEntries).toEqual(beforeEntries);
  });

  it('reflects existing workspace and session counts', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;

    const wsRes = await fetch(`${base}/api/workspaces/default`, { method: 'POST' });
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };
    const sessRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ workspaceId: workspace.id, backend: 'lmstudio' }),
    });
    expect(sessRes.status).toBe(201);

    const statusRes = await fetch(`${base}/api/onboarding/status`);
    const body = (await statusRes.json()) as { workspaceCount: number; sessionCount: number };
    expect(body.workspaceCount).toBe(1);
    expect(body.sessionCount).toBe(1);
  });
});
