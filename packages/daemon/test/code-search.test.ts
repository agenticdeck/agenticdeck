import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalCodeDatabase, startDaemon, type RunningDaemon } from '@local-code/daemon';
import { createEmbedder, type AgentEvent, type CodeSearchStatus } from '@local-code/core';

// Vite can't resolve `node:sqlite` from an import
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const json = { 'Content-Type': 'application/json' };
let daemon: RunningDaemon | null = null;
let mock: http.Server | null = null;
const tmpDirs: string[] = [];
const prevHome = process.env.LOCAL_CODE_HOME;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  await new Promise<void>((r) => (mock ? mock.close(() => r()) : r()));
  mock = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function tmpDir(prefix: string) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

/** Mock LM Studio (first step calls `search_code`) that also serves `/v1/embeddings`. */
async function startMock() {
  const chats: Array<{ messages: Array<{ role: string; content: string }>; tools: Array<{ function: { name: string } }> }> =
    [];
  let callTool = true;
  mock = http.createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
      return;
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (req.url === '/v1/embeddings') {
        res.setHeader('Content-Type', 'application/json');
        const data = (body.input as string[]).map((t, index) => ({
          index,
          embedding: [t.includes('invoice') ? 1 : 0, t.includes('login') ? 1 : 0, 0.01],
        }));
        res.end(JSON.stringify({ data }));
        return;
      }
      chats.push(body);
      const offered = (body.tools as Array<{ function: { name: string } }>).some((t) => t.function.name === 'search_code');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const delta =
        offered && callTool
          ? {
              delta: {
                tool_calls: [
                  { index: 0, id: 'c1', type: 'function', function: { name: 'search_code', arguments: '{"query":"invoice"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            }
          : { delta: { content: 'done' }, finish_reason: 'stop' };
      if (offered) callTool = false;
      res.write(`data: ${JSON.stringify({ choices: [delta] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mock!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mock.address() as { port: number }).port}`, chats };
}

async function runTurn(base: string, sessionId: string) {
  const events: AgentEvent[] = [];
  const done = new Promise<void>((resolve, reject) => {
    const unsub = daemon!.sessions.subscribe((evt) => {
      if (evt.sessionId !== sessionId) return;
      events.push(evt);
      if (evt.type === 'turn_complete') (unsub(), resolve());
      else if (evt.type === 'turn_error') (unsub(), reject(new Error(evt.error)));
    });
  });
  const res = await fetch(`${base}/api/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ prompt: 'where are invoices made?' }),
  });
  expect(res.ok).toBe(true);
  await done;
  return events;
}

describe('search by meaning (daemon)', () => {
  it('adds its tables and column to an existing database without losing data', async () => {
    process.env.LOCAL_CODE_HOME = await tmpDir('lc-search-home-');
    const file = path.join(process.env.LOCAL_CODE_HOME, 'state.db');
    const first = new LocalCodeDatabase(file);
    const ws = first.createOrOpenWorkspace(await tmpDir('lc-search-ws-'));
    first.close();
    // Back to the schema from before this feature
    const raw = new DatabaseSync(file);
    raw.exec('DROP TABLE code_index_chunks; DROP TABLE code_index_files; DROP TABLE code_index_roots;');
    raw.exec('ALTER TABLE workspaces DROP COLUMN code_search;');
    raw.close();

    const db = new LocalCodeDatabase(file);
    expect(db.getWorkspace(ws.id)?.path).toBe(ws.path);
    expect(db.getCodeSearchEnabled(ws.id)).toBe(false);
    const store = db.codeIndexStore(ws.id);
    const info = { mtimeMs: 1.5, size: 3, hash: 'h', model: 'm' };
    store.putFile('root', 'a.ts', info, [{ startLine: 1, endLine: 2, vector: Float32Array.of(0.6, 0.8) }]);
    expect(store.files('root').get('a.ts')).toEqual(info);
    expect([...store.findByHash('h', 'm')![0].vector]).toEqual([...Float32Array.of(0.6, 0.8)]);
    // Replacing a file replaces its chunks
    store.putFile('root', 'a.ts', info, [{ startLine: 3, endLine: 4, vector: Float32Array.of(1, 0) }]);
    expect([...store.chunks('root', 'm')].map((c) => c.startLine)).toEqual([3]);
    db.deleteWorkspace(ws.id);
    expect(db.getCodeIndexCounts('root')).toEqual({ files: 0, chunks: 0 });
    db.close();
  });

  it('is off by default, and once indexed offers search_code to the local model', async () => {
    const llm = await startMock();
    process.env.LOCAL_CODE_HOME = await tmpDir('lc-search-home-');
    const work = await tmpDir('lc-search-work-');
    await fs.writeFile(path.join(work, 'billing.ts'), 'export function invoice() {}\n');
    await fs.writeFile(path.join(work, 'auth.ts'), 'export function login() {}\n');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    daemon.sessions.codeSearch.embedder = createEmbedder(llm.url, 'fake');
    const call = async <T>(url: string, method: string, body?: unknown) =>
      (await (await fetch(`${base}${url}`, { method, headers: json, body: body ? JSON.stringify(body) : undefined })).json()) as T;
    await call('/api/settings', 'PUT', { localProvider: 'lmstudio', lmStudioUrl: llm.url });
    const { workspace } = await call<{ workspace: { id: string } }>('/api/workspaces', 'POST', { path: work });
    const { session } = await call<{ session: { id: string } }>('/api/sessions', 'POST', {
      workspaceId: workspace.id,
      backend: 'lmstudio',
      modelId: 'm',
      approvalMode: 'ask',
    });
    const url = `/api/workspaces/${workspace.id}/code-search`;

    await runTurn(base, session.id);
    expect((await call<CodeSearchStatus>(url, 'GET')).enabled).toBe(false);
    expect(llm.chats[0].tools.map((t) => t.function.name)).not.toContain('search_code');
    expect(JSON.stringify(llm.chats[0].messages)).not.toContain('search_code');

    await call(url, 'PUT', { enabled: true });
    await daemon.sessions.codeSearch.update(workspace.id, work);
    const status = await call<CodeSearchStatus>(url, 'GET');
    expect(status).toMatchObject({ enabled: true, files: 2, chunks: 2, error: null });
    expect(status.indexedAt).not.toBeNull();

    const events = await runTurn(base, session.id);
    expect(JSON.stringify(llm.chats[1].messages)).toContain('[Search by Meaning]');
    const result = events.find((e) => e.type === 'tool_result');
    expect(JSON.stringify(result)).toContain('billing.ts:1-1');
    expect(events.some((e) => e.type === 'tool_approval_required')).toBe(false);
  });
});
