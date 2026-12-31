import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { startDaemon, type DaemonHandle } from '../src/index.js';
import { sanitizeChainPlanLink } from '../src/runtime/chain-plan-link.js';
import type { JobChain } from '../src/runtime/job-chains.js';

// Vite 5 can't resolve `node:sqlite` in an import, so load it through Node
const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let prevHome: string | undefined;
let tmp: string;
let daemon: DaemonHandle | null = null;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-plan-link-'));
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const LINK = { slug: 'offline-mode', phaseId: 'P1', planTitle: 'Offline mode' };

/** A daemon on a file database with one trusted workspace. Chains are paused at once, so no agent is needed. */
async function setup() {
  const work = path.join(tmp, 'repo');
  await fs.mkdir(work, { recursive: true });
  execFileSync('git', ['init', '-b', 'work'], { cwd: work, stdio: 'ignore' });
  const dbPath = path.join(tmp, 'app.db');
  const start = async () => {
    daemon = await startDaemon({ port: 0, dbPath });
    return daemon;
  };
  await start();
  const call = async <T>(method: string, route: string, body?: unknown) => {
    const res = await fetch(`${daemon!.url}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const { workspace } = (await call<{ workspace: { id: string } }>('POST', '/api/workspaces', { path: work })).body;
  daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true });
  const create = (extra: Record<string, unknown> = {}) =>
    call<{ chain: JobChain; error?: string }>('POST', '/api/job-chains', {
      workspaceId: workspace.id,
      title: 'My chain',
      jobs: [{ title: 'Job 1', prompt: 'do it' }],
      ...extra,
    });
  const list = async () => (await call<{ chains: JobChain[] }>('GET', '/api/job-chains')).body.chains;
  const get = async (id: string) => (await call<{ chain: JobChain }>('GET', `/api/job-chains/${id}`)).body.chain;
  const restart = async (edit?: (db: DatabaseSync) => void) => {
    await daemon!.close();
    daemon = null;
    if (edit) {
      const db = new sqlite.DatabaseSync(dbPath);
      edit(db);
      db.close();
    }
    await start();
  };
  return { create, list, get, restart };
}

describe('job chain plan link', () => {
  it('accepts only a complete, safe link', () => {
    expect(sanitizeChainPlanLink({ ...LINK, planTitle: '  Offline\n mode  ', extra: 1 })).toEqual(LINK);
    for (const bad of [
      null,
      'offline-mode',
      {},
      { ...LINK, slug: '../secrets' },
      { ...LINK, slug: '' },
      { ...LINK, phaseId: 'one' },
      { ...LINK, planTitle: '   ' },
    ]) {
      expect(sanitizeChainPlanLink(bad)).toBeNull();
    }
  });

  it('is stored on create, returned by every read and kept across a restart', async () => {
    const t = await setup();
    const res = await t.create({ planLink: LINK });
    expect(res.status).toBe(201);
    expect(res.body.chain.planLink).toEqual(LINK);
    expect(res.body.chain.title).toBe('My chain');
    const { id } = res.body.chain;
    expect((await t.get(id)).planLink).toEqual(LINK);
    expect((await t.list())[0]!.planLink).toEqual(LINK);
    await t.restart();
    expect((await t.get(id)).planLink).toEqual(LINK);
    expect((await t.list())[0]!.planLink).toEqual(LINK);
  });

  it('rejects an incomplete link without creating a chain', async () => {
    const t = await setup();
    const res = await t.create({ planLink: { slug: 'offline-mode' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('planLink');
    expect(await t.list()).toEqual([]);
  });

  it('leaves a chain without a link alone', async () => {
    const t = await setup();
    const res = await t.create();
    expect(res.status).toBe(201);
    expect(res.body.chain).not.toHaveProperty('planLink');
    await t.restart();
    expect((await t.list())[0]).not.toHaveProperty('planLink');
  });

  it('loads chains stored by an older version, and drops a damaged link', async () => {
    const t = await setup();
    const older = (await t.create({ planLink: LINK })).body.chain;
    const damaged = (await t.create({ planLink: LINK })).body.chain;
    await t.restart((db) => {
      // What an older version wrote: the same table, no `planLink` in the document
      db.prepare("UPDATE job_chains SET chain_json = json_remove(chain_json, '$.planLink') WHERE id = ?").run(older.id);
      db.prepare("UPDATE job_chains SET chain_json = json_set(chain_json, '$.planLink', 'junk') WHERE id = ?").run(damaged.id);
    });
    const chains = await t.list();
    expect(chains.map((c) => c.id).sort()).toEqual([older.id, damaged.id].sort());
    for (const c of chains) expect(c).not.toHaveProperty('planLink');
  });
});
