import fs from 'node:fs';
import path from 'node:path';
import {
  buildEmbeddingArgs,
  createEmbedder,
  EMBEDDING_MODEL,
  getLocalCodeHome,
  NativeModelServer,
  searchCodeIndex,
  updateCodeIndex,
  type CodeSearchStatus,
  type Embedder,
  type SearchHit,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { NativeJob, NativeModelService } from './native-service.js';

/** Input size of the embedding model (tokens); chunks are cut well below it. */
const EMBEDDING_CONTEXT = 2048;
/** The embedding server is stopped after this long without use. */
const IDLE_STOP_MS = 10 * 60_000;

interface IndexRun {
  controller: AbortController;
  promise: Promise<void>;
  /** A run queued for changes made after this one listed the files */
  again?: Promise<void>;
  done: number;
  total: number;
}

/**
 * Search by meaning: owns a second `llama-server` (embeddings only, separate from the chat model,
 * so neither unloads the other) and keeps each enabled folder's index up to date.
 */
export class CodeSearchService {
  readonly server = new NativeModelServer(buildEmbeddingArgs);
  /** Replaces the embedding server (tests). */
  embedder: Embedder | null = null;
  private readonly runs = new Map<string, IndexRun>();
  private readonly errors = new Map<string, string>();
  private starting: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private downloadJobId: string | null = null;
  private closed = false;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly native: NativeModelService
  ) {}

  modelPath(): string {
    return path.join(getLocalCodeHome(), 'embeddings', EMBEDDING_MODEL.fileName);
  }

  private modelInstalled(): boolean {
    return Boolean(this.embedder) || fs.existsSync(this.modelPath());
  }

  private async engineInstalled(): Promise<boolean> {
    return Boolean(this.embedder) || (await this.native.activeEngine()) !== null;
  }

  private async available(): Promise<boolean> {
    return this.modelInstalled() && (await this.engineInstalled());
  }

  downloadModel(): NativeJob {
    const job = this.native.downloadEmbeddingModel(this.modelPath());
    this.downloadJobId = job.id;
    return job;
  }

  async status(workspaceId: string, folder: string): Promise<CodeSearchStatus> {
    const root = path.resolve(folder);
    const run = this.runs.get(root);
    const job = this.downloadJobId ? this.native.getJob(this.downloadJobId) : undefined;
    return {
      enabled: this.db.getCodeSearchEnabled(workspaceId),
      engineInstalled: await this.engineInstalled(),
      modelInstalled: this.modelInstalled(),
      modelName: EMBEDDING_MODEL.name,
      modelSizeBytes: EMBEDDING_MODEL.sizeBytes,
      download: job ? { status: job.status, received: job.received, total: job.total, error: job.error } : null,
      indexing: run ? { done: run.done, total: run.total } : null,
      indexedAt: this.db.getCodeIndexedAt(root, EMBEDDING_MODEL.id),
      ...this.db.getCodeIndexCounts(root),
      error: this.errors.get(root) ?? null,
    };
  }

  async setEnabled(workspaceId: string, folder: string, enabled: boolean): Promise<void> {
    this.db.setCodeSearchEnabled(workspaceId, enabled);
    if (!enabled) {
      const runs = [...this.runs.values()];
      for (const run of runs) run.controller.abort();
      await Promise.all(runs.map((r) => r.promise));
      if (this.runs.size === 0) await this.server.unload();
    } else if (await this.available()) {
      void this.update(workspaceId, folder);
    }
  }

  async rebuild(workspaceId: string, folder: string): Promise<void> {
    const root = path.resolve(folder);
    await this.stopRun(root);
    this.db.deleteCodeIndex({ workspaceId });
    if (this.db.getCodeSearchEnabled(workspaceId) && (await this.available())) void this.update(workspaceId, root);
  }

  /**
   * For a local turn: refreshes the folder's index in the background and returns the search
   * function once the index is ready (null: off, not installed, or still being built).
   */
  async forTurn(workspaceId: string, folder: string) {
    if (!this.db.getCodeSearchEnabled(workspaceId) || !(await this.available())) return null;
    const root = path.resolve(folder);
    const ready = this.db.getCodeIndexedAt(root, EMBEDDING_MODEL.id) !== null;
    void this.update(workspaceId, root);
    if (!ready) return null;
    return (query: string, signal?: AbortSignal) => this.search(workspaceId, root, query, signal);
  }

  async search(workspaceId: string, folder: string, query: string, signal?: AbortSignal): Promise<SearchHit[]> {
    const root = path.resolve(folder);
    // Pick up edits made during this turn first
    await untilAborted(this.update(workspaceId, root), signal);
    return searchCodeIndex({
      root,
      store: this.db.codeIndexStore(workspaceId),
      embed: await this.getEmbedder(),
      model: EMBEDDING_MODEL.id,
      query,
      queryPrefix: EMBEDDING_MODEL.queryPrefix,
      signal,
    });
  }

  /** Incremental update, one run per folder; errors are kept for the status panel. */
  update(workspaceId: string, folder: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const root = path.resolve(folder);
    const current = this.runs.get(root);
    if (current) {
      current.again ??= current.promise.then(() =>
        current.controller.signal.aborted ? undefined : this.update(workspaceId, root)
      );
      return current.again;
    }
    const run: IndexRun = { controller: new AbortController(), promise: Promise.resolve(), done: 0, total: 0 };
    this.runs.set(root, run);
    run.promise = this.index(workspaceId, root, run).finally(() => this.runs.delete(root));
    return run.promise;
  }

  private async index(workspaceId: string, root: string, run: IndexRun): Promise<void> {
    const signal = run.controller.signal;
    try {
      // Started only if something has to be embedded
      let embed: Embedder | null = null;
      await updateCodeIndex({
        root,
        store: this.db.codeIndexStore(workspaceId),
        embed: async (texts, s) => {
          embed ??= await this.getEmbedder();
          this.touchIdleTimer();
          return embed(texts, s);
        },
        model: EMBEDDING_MODEL.id,
        documentPrefix: EMBEDDING_MODEL.documentPrefix,
        signal,
        onProgress: (done, total) => {
          run.done = done;
          run.total = total;
        },
      });
      signal.throwIfAborted();
      this.db.setCodeIndexed(workspaceId, root, EMBEDDING_MODEL.id);
      this.errors.delete(root);
    } catch (err) {
      if (!signal.aborted) this.errors.set(root, err instanceof Error ? err.message : String(err));
    }
  }

  private async getEmbedder(): Promise<Embedder> {
    if (this.embedder) return this.embedder;
    await this.ensureServer();
    this.touchIdleTimer();
    return createEmbedder(this.server.getState().baseUrl!, EMBEDDING_MODEL.id);
  }

  private ensureServer(): Promise<void> {
    if (this.server.getState().status === 'loaded') return Promise.resolve();
    this.starting ??= (async () => {
      const engine = await this.native.activeEngine();
      if (!engine) throw new Error('The built-in engine is not installed (Settings → Local models).');
      if (!this.modelInstalled()) throw new Error('The embedding model is not downloaded (Settings → Local models → Advanced).');
      await this.server.load(
        engine,
        {
          id: EMBEDDING_MODEL.id,
          name: EMBEDDING_MODEL.name,
          path: this.modelPath(),
          sizeBytes: EMBEDDING_MODEL.sizeBytes,
          root: path.dirname(this.modelPath()),
        },
        { contextLength: EMBEDDING_CONTEXT, gpuLayers: 0, flashAttention: 'auto', useMmproj: false, extraArgs: [] }
      );
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.server.unload(), IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  private async stopRun(root: string): Promise<void> {
    const run = this.runs.get(root);
    if (!run) return;
    run.controller.abort();
    await run.promise;
  }

  /** The folder is going away (worktree or workspace removed, or moved). */
  async drop(folder: string): Promise<void> {
    const root = path.resolve(folder);
    await this.stopRun(root);
    this.errors.delete(root);
    this.db.deleteCodeIndex({ root });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const runs = [...this.runs.values()];
    for (const run of runs) run.controller.abort();
    // Unloading first ends a server start the runs may be waiting for
    await this.server.unload();
    await Promise.all(runs.map((r) => r.promise));
    await this.server.unload();
  }
}

function untilAborted(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
