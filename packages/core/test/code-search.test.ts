import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildEmbeddingArgs,
  CHUNK_MAX_LINES,
  chunkFile,
  createEmbedder,
  searchCodeIndex,
  updateCodeIndex,
  type CodeIndexStore,
  type IndexedFile,
  type StoredChunk,
} from '../src/index.js';

/** Fake `/v1/embeddings`: one dimension per topic word, so ranking is predictable. */
const TOPICS = ['login', 'invoice', 'render'];
let server: http.Server;
let inputs: string[] = [];
let baseUrl = '';
let root = '';

beforeEach(async () => {
  inputs = [];
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const texts = (JSON.parse(raw) as { input: string[] }).input;
      inputs.push(...texts);
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: texts.map((t, index) => ({
            index,
            embedding: [...TOPICS.map((w) => t.toLowerCase().split(w).length - 1), 0.01],
          })),
        })
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-search-'));
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(root, { recursive: true, force: true });
});

function memoryStore(): CodeIndexStore {
  const roots = new Map<string, Map<string, { file: IndexedFile; chunks: Array<Omit<StoredChunk, 'path'>> }>>();
  const of = (r: string) => roots.get(r) ?? roots.set(r, new Map()).get(r)!;
  return {
    files: (r) => new Map([...of(r)].map(([p, v]) => [p, v.file])),
    putFile: (r, p, file, chunks) => void of(r).set(p, { file, chunks }),
    touchFile: (r, p, mtimeMs, size) => Object.assign(of(r).get(p)!.file, { mtimeMs, size }),
    deleteFiles: (r, paths) => paths.forEach((p) => of(r).delete(p)),
    findByHash: (hash, model) => {
      for (const files of roots.values()) {
        for (const v of files.values()) if (v.file.hash === hash && v.file.model === model) return v.chunks;
      }
      return null;
    },
    chunks: (r) => [...of(r)].flatMap(([p, v]) => v.chunks.map((c) => ({ path: p, ...c }))),
  };
}

const write = (name: string, text: string) => fs.writeFile(path.join(root, name), text);

describe('chunkFile', () => {
  it('splits at the repo map symbols, keeping the comment above with its symbol', () => {
    const body = (n: number) => Array.from({ length: n }, (_, i) => `  step${i}();`);
    const source = [
      "import x from 'x';",
      ...body(5),
      '// Signs the user in',
      'export function login() {',
      ...body(5),
      '}',
      'export function logout() {',
      ...body(5),
      '}',
    ].join('\n');
    const chunks = chunkFile('auth.ts', source);
    expect(chunks).toHaveLength(3);
    expect(chunks[1].text.startsWith('// Signs the user in\nexport function login()')).toBe(true);
    expect(chunks[2].text.startsWith('export function logout()')).toBe(true);
    expect(chunks[0].startLine).toBe(1);
    expect(chunks[2].endLine).toBe(source.split('\n').length);
  });

  it('uses 60-line windows without symbols', () => {
    const chunks = chunkFile('notes.txt', Array.from({ length: 150 }, (_, i) => `line ${i}`).join('\n'));
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([
      [1, CHUNK_MAX_LINES],
      [61, 120],
      [121, 150],
    ]);
    expect(chunkFile('empty.txt', '')).toEqual([]);
  });
});

describe('code index', () => {
  const update = (store: CodeIndexStore, model = 'fake', folder = root) =>
    updateCodeIndex({ root: folder, store, embed: createEmbedder(baseUrl, model), model });

  it('re-embeds only changed files and forgets deleted ones', async () => {
    await write('auth.ts', 'export const login = 1;\n');
    await write('billing.ts', 'export const invoice = 1;\n');
    await write('package-lock.json', '{}\n');
    await write('logo.png', 'binary');
    const store = memoryStore();

    expect(await update(store)).toEqual({ embedded: 2, unchanged: 0, removed: 0 });
    inputs = [];
    expect(await update(store)).toEqual({ embedded: 0, unchanged: 2, removed: 0 });
    expect(inputs).toEqual([]);

    // Same content with a new modification time: hashed, not embedded again
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(root, 'auth.ts'), later, later);
    expect(await update(store)).toEqual({ embedded: 0, unchanged: 2, removed: 0 });
    expect(inputs).toEqual([]);

    await write('billing.ts', 'export const invoice = 2; // changed\n');
    await fs.rm(path.join(root, 'auth.ts'));
    expect(await update(store)).toEqual({ embedded: 1, unchanged: 0, removed: 1 });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('billing.ts');

    // Another embedding model means new vectors
    expect(await update(store, 'other')).toEqual({ embedded: 1, unchanged: 0, removed: 0 });
  });

  it('keeps the index when the folder is missing', async () => {
    await write('auth.ts', 'export const login = 1;\n');
    const store = memoryStore();
    await update(store);
    await fs.rename(root, `${root}-moved`);
    await expect(update(store)).rejects.toThrow();
    expect(store.files(path.resolve(root)).size).toBe(1);
    await fs.rename(`${root}-moved`, root);
  });

  it('ranks chunks by similarity to the query and returns their current lines', async () => {
    await write('auth.ts', 'export function login() {}\n// login token\n');
    await write('billing.ts', 'export function invoice() {}\n');
    await write('view.ts', 'export function render() {}\n');
    const store = memoryStore();
    await update(store);

    const hits = await searchCodeIndex({
      root,
      store,
      embed: createEmbedder(baseUrl, 'fake'),
      model: 'fake',
      query: 'how is the invoice built',
      queryPrefix: 'search_query: ',
      limit: 2,
    });
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ path: 'billing.ts', startLine: 1, endLine: 1 });
    expect(hits[0].text).toBe('export function invoice() {}');
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(inputs.at(-1)).toBe('search_query: how is the invoice built');
  });
});

it('runs the embedding server on the CPU with embeddings on', () => {
  const args = buildEmbeddingArgs(
    { id: 'e', name: 'e', path: 'e.gguf', sizeBytes: 1, root: '.' },
    1234,
    { contextLength: 2048, gpuLayers: 0, flashAttention: 'auto', useMmproj: false, extraArgs: [] }
  );
  expect(args).toContain('--embedding');
  expect(args.join(' ')).toContain('-ngl 0');
});
