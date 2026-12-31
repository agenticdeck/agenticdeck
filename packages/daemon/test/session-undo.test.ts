import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

describe('session soft-delete and restore', () => {
  it('soft-deletes a session with ?soft=1, hides it from listings, and restores it via POST /api/sessions/:id/restore', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-undo-'));
    prevHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = tmp;
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };

    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ path: tmp }),
      })
    ).json()) as { workspace: { id: string } };

    const { session } = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ workspaceId: workspace.id, title: 'Keep me' }),
      })
    ).json()) as { session: { id: string; title: string } };

    // Soft-delete
    const delRes = await fetch(`${base}/api/sessions/${session.id}?soft=1`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, undoable: true });

    // Hidden from listSessions
    const listAfterDel = (await (await fetch(`${base}/api/sessions`)).json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(listAfterDel.sessions.some((s) => s.id === session.id)).toBe(false);

    // Restore
    const restoreRes = await fetch(`${base}/api/sessions/${session.id}/restore`, { method: 'POST' });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as { session: { id: string; title: string } };
    expect(restored.session.id).toBe(session.id);
    expect(restored.session.title).toBe('Keep me');

    // Back in listSessions
    const listAfterRestore = (await (await fetch(`${base}/api/sessions`)).json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(listAfterRestore.sessions.some((s) => s.id === session.id)).toBe(true);

    // Restoring an already-active session returns 404
    const restoreAgain = await fetch(`${base}/api/sessions/${session.id}/restore`, { method: 'POST' });
    expect(restoreAgain.status).toBe(404);
  });

  it('keeps hard delete as default when ?soft=1 is not passed', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-undo-hard-'));
    prevHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = tmp;
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };

    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ path: tmp }),
      })
    ).json()) as { workspace: { id: string } };

    const { session } = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ workspaceId: workspace.id, title: 'Hard delete' }),
      })
    ).json()) as { session: { id: string } };

    const delRes = await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, undoable: false });

    const restoreRes = await fetch(`${base}/api/sessions/${session.id}/restore`, { method: 'POST' });
    expect(restoreRes.status).toBe(404);
  });
});
