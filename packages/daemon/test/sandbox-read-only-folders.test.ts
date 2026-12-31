import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { SandboxUnavailableError, validateSandboxExtraReadOnlyPaths } from '@local-code/core';
import { startDaemon } from '@local-code/daemon';
import { LocalCodeDatabase } from '../src/db/database.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const dirs: string[] = [];
const closeFns: Array<() => void | Promise<void>> = [];

async function tmp(prefix = 'lc-sbx-ro-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closeFns.length) await closeFns.pop()!();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function setupServer() {
  const dataDir = await tmp('lc-sbx-data-');
  const workspaceDir = await tmp('lc-sbx-ws-');

  const prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = dataDir;
  closeFns.push(() => {
    if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
    else process.env.LOCAL_CODE_HOME = prevHome;
  });

  const daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  closeFns.push(() => daemon.close());
  const ws = daemon.db.createOrOpenWorkspace(workspaceDir, 'ws');

  const putSecurity = async (body: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/workspaces/${ws.id}/security`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${daemon.localAuthToken}`,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  return { dataDir, db: daemon.db, sessions: daemon.sessions, ws, putSecurity };
}

describe('sandbox extra read-only tool folders validation', () => {
  it('accepts valid tool subfolders and deduplicates trimmed entries', async () => {
    const homeDir = await tmp('val-home-');
    const dataDir = await tmp('val-data-');
    const toolDir = path.join(homeDir, '.cache', 'lc-node');
    await fs.mkdir(toolDir, { recursive: true });

    const res = validateSandboxExtraReadOnlyPaths([` ${toolDir} `, '', toolDir], {
      homeDir,
      localCodeHome: dataDir,
    });
    expect(res).toEqual({ ok: true, paths: [path.resolve(toolDir)] });
  });

  it('refuses non-array, non-string, relative, missing, and file paths', async () => {
    const homeDir = await tmp('val-home-');
    const dataDir = await tmp('val-data-');
    const filePath = path.join(homeDir, 'tool-file');
    await fs.writeFile(filePath, 'x', 'utf8');
    const opts = { homeDir, localCodeHome: dataDir };

    expect(validateSandboxExtraReadOnlyPaths('not-an-array', opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([123], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths(['relative/tools'], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([path.join(homeDir, 'missing')], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([filePath], opts).ok).toBe(false);
  });

  it('refuses root, home folder, app data folder, sensitive paths, parents, and symlinks', async () => {
    const homeDir = await tmp('val-home-');
    const dataDir = await tmp('val-data-');
    const sshDir = path.join(homeDir, '.ssh');
    const awsDir = path.join(homeDir, '.aws');
    const gnupgDir = path.join(homeDir, '.gnupg');
    const ghDir = path.join(homeDir, '.config', 'gh');
    const dataSub = path.join(dataDir, 'sub');
    const repoHooks = path.join(homeDir, 'repo', '.git', 'hooks');
    const symlinkToSsh = path.join(homeDir, 'safe-link');
    const symlinkToData = path.join(homeDir, 'data-link');
    const safeTool = path.join(homeDir, '.cache', 'node');

    for (const dir of [sshDir, awsDir, gnupgDir, ghDir, dataSub, repoHooks, safeTool]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.symlink(sshDir, symlinkToSsh);
    await fs.symlink(dataDir, symlinkToData);

    const opts = { homeDir, localCodeHome: dataDir };

    // Filesystem root & home folder itself
    expect(validateSandboxExtraReadOnlyPaths(['/'], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([homeDir], opts).ok).toBe(false);

    // App data folder: exact, child, parent, symlink
    expect(validateSandboxExtraReadOnlyPaths([dataDir], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([dataSub], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([path.dirname(dataDir)], opts).ok).toBe(false);
    expect(validateSandboxExtraReadOnlyPaths([symlinkToData], opts).ok).toBe(false);

    // Sensitive paths: exact, parent (~/.config contains ~/.config/gh), symlink, .git/hooks
    for (const forbidden of [sshDir, awsDir, gnupgDir, ghDir, path.join(homeDir, '.config'), repoHooks, symlinkToSsh]) {
      expect(validateSandboxExtraReadOnlyPaths([forbidden], opts).ok, `should reject ${forbidden}`).toBe(false);
    }

    // Sibling tool folder inside home is allowed
    expect(validateSandboxExtraReadOnlyPaths([safeTool], opts)).toEqual({ ok: true, paths: [safeTool] });
  });
});

describe('sandbox extra read-only tool folders storage & API', () => {
  it('defaults to empty, migrates old DBs, and persists across reopen', async () => {
    const dbFile = path.join(await tmp('db-'), 'state.db');
    const wsDir = await tmp('ws-');
    const toolDir = await tmp('tool-');

    const first = new LocalCodeDatabase(dbFile);
    const ws = first.createOrOpenWorkspace(wsDir, 'ws');
    expect(first.getWorkspaceSecurity(ws.id)?.sandboxExtraReadOnlyPaths).toEqual([]);
    first.updateWorkspaceSecurity(ws.id, { sandboxExtraReadOnlyPaths: [toolDir, ` ${toolDir} `] });
    first.close();

    const reopened = new LocalCodeDatabase(dbFile);
    expect(reopened.getWorkspaceSecurity(ws.id)?.sandboxExtraReadOnlyPaths).toEqual([toolDir]);
    reopened.close();

    const raw = new DatabaseSync(dbFile);
    raw.exec('ALTER TABLE workspaces DROP COLUMN sandbox_extra_read_only_paths');
    raw.close();

    const migrated = new LocalCodeDatabase(dbFile);
    expect(migrated.getWorkspaceSecurity(ws.id)?.sandboxExtraReadOnlyPaths).toEqual([]);
    migrated.close();
  });

  it('validates via PUT /api/workspaces/:id/security and fails closed when a saved folder disappears', async () => {
    const { dataDir, sessions, db, ws, putSecurity } = await setupServer();
    const toolDir = await tmp('api-tool-');

    expect((await putSecurity({ sandboxExtraReadOnlyPaths: ['relative/path'] })).status).toBe(400);
    expect((await putSecurity({ sandboxExtraReadOnlyPaths: [dataDir] })).status).toBe(400);
    expect((await putSecurity({ sandboxExtraReadOnlyPaths: [os.homedir()] })).status).toBe(400);

    const saved = await putSecurity({ sandboxMode: 'bwrap', sandboxExtraReadOnlyPaths: [toolDir] });
    expect(saved.status).toBe(200);
    expect(saved.body.security.sandboxExtraReadOnlyPaths).toEqual([toolDir]);

    const updatedWs = db.getWorkspace(ws.id)!;
    expect(sessions.workspaceRuntimeSafety(updatedWs).sandbox?.extraReadOnlyPaths).toEqual([toolDir]);

    // Remove the folder and verify assertSandboxReady fails closed with a clear error
    await fs.rm(toolDir, { recursive: true, force: true });
    sessions.detectSandboxes = async () => ({
      bwrap: { available: true, path: '/usr/bin/bwrap' },
      container: { available: false },
    });
    await expect(sessions.assertSandboxReady(sessions.workspaceRuntimeSafety(updatedWs).sandbox)).rejects.toThrow(
      SandboxUnavailableError
    );
    await expect(sessions.assertSandboxReady(sessions.workspaceRuntimeSafety(updatedWs).sandbox)).rejects.toThrow(
      /does not exist/i
    );
  });
});
