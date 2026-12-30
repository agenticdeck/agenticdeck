import fs from 'node:fs/promises';
import os from 'node:os';
import {
  freeMemory,
  loadBytes,
  NativeModelServer,
  planLoad,
  type FreeMemory,
  type InstalledEngine,
  type NativeModelFile,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { NativeHelperHook, NativeModelService } from './native-service.js';

const MIB = 1024 * 1024;
/** Fixed: the helper only gets short jobs, and a small context keeps its memory predictable. */
export const HELPER_CONTEXT = 8192;
/** The helper is unloaded after this long without a request. */
export const HELPER_IDLE_MS = 10 * 60_000;
/** How long a main-model load waits for a running helper request before stopping it. */
export const HELPER_BUSY_WAIT_MS = 5_000;
/** A small model that takes longer than this is given up, so the caller isn't kept waiting. */
export const HELPER_LOAD_LIMIT_MS = 2 * 60_000;

/** A loaded helper, reserved for one request until `release()` is called. */
export interface HelperLease {
  available: true;
  modelId: string;
  baseUrl: string;
  contextLength: number;
  /** Call when the request ends, also when it failed; more than once does no harm. */
  release: () => void;
}

/** Not an error: the caller uses the main model instead. */
export interface HelperUnavailable {
  available: false;
  reason: string;
}

export interface NativeHelperCandidate {
  id: string;
  name: string;
  sizeBytes: number;
}

/** For Settings: `reason` says why it could not be used right now, also before the first request. */
export interface NativeHelperDescription extends NativeHelperStatus {
  /** Models that can be chosen: not the main one and no embedding models, smallest first */
  candidates: NativeHelperCandidate[];
}

export interface NativeHelperStatus {
  enabled: boolean;
  /** The helper chosen in Settings */
  modelId: string | null;
  state: 'idle' | 'loading' | 'loaded';
  /** A request is using it */
  busy: boolean;
  /** Estimated memory of the loaded helper, which a main-model load gets back */
  memoryBytes: number;
  /** Why the helper was last unavailable; null once it loads */
  reason: string | null;
}

/** Embedding and reranking models can't chat. */
export function isEmbeddingModel(model: Pick<NativeModelFile, 'name' | 'architecture'>): boolean {
  return /bert|embedding|t5encoder/i.test(model.architecture ?? '') || /embed|rerank/i.test(model.name);
}

const gb = (bytes: number) => `${(Math.max(0, bytes) / 1e9).toFixed(1)} GB`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Optional small model in a second `llama-server`, next to the main one. The main model always has
 * priority: the helper only takes memory that is left over and is stopped before the main model loads.
 */
export class NativeHelperService implements NativeHelperHook {
  readonly server = new NativeModelServer();
  /** The load in progress, shared by all callers; resolves to why it failed, or null. */
  private loading: Promise<string | null> | null = null;
  private stopping: Promise<void> | null = null;
  /** Raised by every stop, so a load that was under way knows it was cancelled */
  private epoch = 0;
  private readonly leases = new Set<symbol>();
  private idleWaiters: Array<() => void> = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private mainLoads = 0;
  private memoryBytes = 0;
  private reason: string | null = null;
  private closed = false;
  /** Why the chosen model last failed to start although it fitted; null once one loads */
  private startFailure: { modelId: string; reason: string } | null = null;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly native: NativeModelService
  ) {
    native.helper = this;
  }

  /** Reserves the helper for one request, loading it on first use. Never throws. */
  async ensureLoaded(): Promise<HelperLease | HelperUnavailable> {
    try {
      const refused = this.refusal();
      if (refused) return this.unavailable(refused);
      const modelId = this.db.getSettings().nativeHelperModelId!;
      if (!this.isReady(modelId)) {
        if (!this.loading && this.leases.size > 0 && this.server.getState().status === 'loaded') {
          return this.unavailable('The previous helper model is still answering a request.');
        }
        this.loading ??= this.load(modelId).finally(() => {
          this.loading = null;
        });
        const failed = await this.loading;
        // Settings or the main model may have changed meanwhile
        const reason = failed ?? this.refusal();
        if (reason) return this.unavailable(reason);
        if (!this.isReady(modelId) || this.db.getSettings().nativeHelperModelId !== modelId) {
          return this.unavailable('The helper model was changed or unloaded while it was loading.');
        }
      }
      return this.lease(modelId);
    } catch (err) {
      return this.unavailable(message(err));
    }
  }

  status(): NativeHelperStatus {
    const s = this.db.getSettings();
    const loaded = this.server.getState().status === 'loaded';
    return {
      enabled: s.nativeHelperEnabled,
      modelId: s.nativeHelperModelId,
      state: this.loading ? 'loading' : loaded ? 'loaded' : 'idle',
      busy: this.leases.size > 0,
      memoryBytes: loaded ? this.memoryBytes : 0,
      reason: this.reason,
    };
  }

  /** The status with a fresh `reason` and the models to choose from; loads nothing. */
  async describe(): Promise<NativeHelperDescription> {
    const models = await this.native.listModels();
    const main = this.native.server.getState().modelId;
    const candidates = models
      .filter((m) => m.id !== main && !isEmbeddingModel(m))
      .map(({ id, name, sizeBytes }) => ({ id, name, sizeBytes }))
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    const status = this.status();
    let reason: string | null = null;
    if (status.enabled && status.state === 'idle') {
      const plan = this.refusal() ?? (await this.plan(status.modelId!, models));
      if (typeof plan === 'string') reason = plan;
      else if (this.startFailure?.modelId === status.modelId) reason = this.startFailure.reason;
    }
    return { ...status, reason, candidates };
  }

  /** Unloads the helper or cancels its load; false (and nothing happens) while a request uses it. */
  async unload(): Promise<boolean> {
    if (this.leases.size > 0) return false;
    await this.stop();
    return true;
  }

  async beforeMainLoad(): Promise<() => void> {
    // From here on ensureLoaded refuses, so nothing new starts during the wait
    this.mainLoads++;
    let held = true;
    try {
      if (this.leases.size > 0) await this.waitUntilIdle(HELPER_BUSY_WAIT_MS);
      await this.stop();
    } catch {
      // The main load goes on and plans with the memory that is really free
    }
    return () => {
      if (held) this.mainLoads--;
      held = false;
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stop().catch(() => {});
  }

  private unavailable(reason: string): HelperUnavailable {
    this.reason = reason;
    return { available: false, reason };
  }

  /** Why the helper can't be used right now, judging by settings and the main model only. */
  private refusal(): string | null {
    const s = this.db.getSettings();
    if (this.closed) return 'AgenticDeck is closing.';
    if (!s.nativeHelperEnabled) return 'The helper model is turned off.';
    if (!s.nativeHelperModelId) return 'No helper model is chosen.';
    if (this.mainLoads > 0) return 'The main model is loading.';
    if (this.native.server.getState().modelId === s.nativeHelperModelId) {
      return 'The helper model is the same as the main model.';
    }
    return null;
  }

  private isWanted(modelId: string): boolean {
    const s = this.db.getSettings();
    return s.localProvider === 'native' && s.nativeHelperEnabled && s.nativeHelperModelId === modelId;
  }

  private isReady(modelId: string): boolean {
    return this.server.isLoaded(modelId);
  }

  private lease(modelId: string): HelperLease | HelperUnavailable {
    const state = this.server.getState();
    if (!state.baseUrl) return this.unavailable('The helper model has no address.');
    const token = Symbol('helper request');
    this.leases.add(token);
    this.clearIdleTimer();
    this.reason = null;
    return {
      available: true,
      modelId,
      baseUrl: state.baseUrl,
      contextLength: state.contextLength ?? HELPER_CONTEXT,
      release: () => {
        // Requests of a server that was stopped no longer count
        if (!this.leases.delete(token) || this.leases.size > 0) return;
        this.notifyIdle();
        // Turned off or replaced during the request: the memory is free again now
        if (this.isWanted(modelId)) this.startIdleTimer();
        else void this.unload().catch(() => {});
      },
    };
  }

  private async load(modelId: string): Promise<string | null> {
    const epoch = this.epoch;
    const cancelled = () => (this.epoch !== epoch ? 'The helper model was stopped while it was loading.' : null);
    let limit: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      // A helper being replaced gives its memory back before the reading
      await this.stopping;
      if (this.server.getState().status !== 'idle') await this.server.unload();
      const plan = await this.plan(modelId, await this.native.listModels());
      if (cancelled()) return cancelled();
      if (typeof plan === 'string') return plan;
      const { engine, model, contextLength } = plan;

      const s = this.db.getSettings();
      limit = setTimeout(() => {
        timedOut = true;
        void this.server.unload();
      }, HELPER_LOAD_LIMIT_MS);
      limit.unref();
      // One attempt: retrying with less would only hide that the memory is short
      const state = await this.server.load(engine, model, {
        contextLength,
        // A layer count is meant for the main model, but "CPU only" applies to both
        gpuLayers: s.nativeGpuLayers === 0 ? 0 : -1,
        flashAttention: s.nativeFlashAttention ?? 'auto',
        useMmproj: false,
        extraArgs: [],
      });
      if (cancelled()) return cancelled();
      if (timedOut || state.status !== 'loaded') {
        await this.server.unload();
        return this.failedToStart(
          modelId,
          timedOut ? 'The helper model took too long to load.' : 'The helper model did not load.'
        );
      }
      this.startFailure = null;
      this.memoryBytes = loadBytes(model, contextLength);
      this.startIdleTimer();
      return null;
    } catch (err) {
      return cancelled() ?? this.failedToStart(modelId, `The helper model could not be loaded: ${message(err)}`);
    } finally {
      clearTimeout(limit);
    }
  }

  private failedToStart(modelId: string, reason: string): string {
    this.startFailure = { modelId, reason };
    return reason;
  }

  /** How to load the model in the memory free right now, or why it can't be. */
  private async plan(
    modelId: string,
    models: NativeModelFile[]
  ): Promise<string | { engine: InstalledEngine; model: NativeModelFile; contextLength: number }> {
    const engine = await this.native.activeEngine();
    if (!engine) return 'The built-in engine is not installed.';
    const model = models.find((m) => m.id === modelId);
    if (!model) return `The helper model "${modelId}" was not found in the model folders.`;
    if (isEmbeddingModel(model)) return `${model.name} is an embedding model and cannot be the helper.`;

    const contextLength = Math.min(HELPER_CONTEXT, model.maxContextLength ?? HELPER_CONTEXT);
    const free = await this.freeNextToMain(engine, models);
    if (!free) return 'The free memory of this computer cannot be read, so the helper model was not loaded.';
    // `shared` makes planLoad strict: elsewhere it would let the weights stay partly on disk
    const { short } = planLoad(model, contextLength, false, { ...free, shared: true });
    if (short) {
      return (
        `Not enough free memory for the helper model ${model.name} next to the main model: ` +
        `it needs about ${gb(short.neededBytes)} and ${gb(short.freeBytes)} can be used now.`
      );
    }
    return { engine, model, contextLength };
  }

  /**
   * Memory free right now with the main model staying loaded. `freeMemory` counts all of the GPU's own
   * memory as free, and the system counts weights mapped from the model file as available RAM, so
   * what the main model uses of either is taken off here.
   * shortcut: GPU memory used by other programs isn't seen; read it from the driver if helpers fail to load.
   */
  private async freeNextToMain(engine: InstalledEngine, models: NativeModelFile[]): Promise<FreeMemory | undefined> {
    const available = await this.native.readAvailableRam();
    if (available === undefined) return undefined;
    const gpu = await this.native.getGpu();
    const main = this.native.server.getState();
    if (main.status !== 'loaded') return freeMemory(gpu, engine.variant, available, os.totalmem());

    const file = models.find((m) => m.id === main.modelId);
    if (!file) return undefined;
    const projector =
      main.options?.useMmproj && file.mmprojPath ? await fs.stat(file.mmprojPath).then((s) => s.size, () => 0) : 0;
    const quant = main.options?.kvCacheQuant === 'q8_0' ? 'q8_0' : 'f16';
    const used = projector + loadBytes(file, main.contextLength ?? main.options?.contextLength ?? 0, quant);

    const variant = engine.variant;
    const vram = variant === 'cpu' ? 0 : (gpu.vramMiB ?? 0) * MIB;
    const outsideVram = Math.max(0, used - vram);
    const left = {
      ...gpu,
      vramMiB: Math.max(0, vram - used) / MIB,
      // Not 0, which would mean "unknown"
      sharedMiB: gpu.sharedMiB && Math.max(1, gpu.sharedMiB - outsideVram / MIB),
    };
    const { shared } = freeMemory(gpu, variant, available, os.totalmem());
    const layers = main.options?.gpuLayers ?? -1;
    const allOnGpu = layers < 0 || layers >= (file.blockCount ?? Infinity);
    // A GPU that shares the RAM pins what it uses, so the reading already leaves that out
    const ram = shared && allOnGpu ? available : available - outsideVram;
    return freeMemory(left, variant, ram, os.totalmem());
  }

  /** Stops the server now, also in the middle of a load; calls made meanwhile share the same stop. */
  private stop(): Promise<void> {
    this.epoch++;
    this.clearIdleTimer();
    this.leases.clear();
    this.notifyIdle();
    this.stopping ??= this.stopServer(this.loading).finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  /** `load`: the one in progress when the stop began. A later one waits for this stop, so it isn't awaited here. */
  private async stopServer(load: Promise<string | null> | null): Promise<void> {
    await this.server.unload();
    // A load that hasn't started its process yet doesn't notice one unload, so repeat until it ends
    let ended = !load;
    while (!ended) {
      ended = await Promise.race([
        load!.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(resolve, 50, false)),
      ]);
      await this.server.unload();
    }
  }

  private waitUntilIdle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private notifyIdle(): void {
    for (const done of this.idleWaiters.splice(0)) done();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private startIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => void this.unload().catch(() => {}), HELPER_IDLE_MS);
    this.idleTimer.unref();
  }
}
