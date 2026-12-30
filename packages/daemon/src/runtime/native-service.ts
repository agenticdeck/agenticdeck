import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  controlsCacheReuse,
  controlsSlotSave,
  controlsSpeculation,
  DEFAULT_CACHE_REUSE_MIN,
  detectGpu,
  detectNvidia,
  downloadHfGguf,
  downloadToFile,
  EMBEDDING_MODEL,
  engineFlags,
  engineSupportsCacheReuse,
  engineSupportsKvCache,
  engineSupportsSlots,
  engineSupportsSlotSave,
  getDefaultModelDirs,
  getInstalledEngine,
  getKvSlotsDir,
  installEngine,
  isMoeModel,
  listHfGgufFiles,
  listInstalledEngines,
  LMStudioClient,
  memoryBudget,
  MOE_FIT_FLAG,
  modelFit,
  freeMemory,
  loadBytes,
  planLoad,
  pruneSlotCache,
  readAvailableRam,
  NativeModelServer,
  recommendedVariant,
  removeEngine,
  removeSessionSlots,
  restoreSlot,
  saveSlot,
  scanNativeModels,
  slotCacheMaxBytes,
  slotFilenameFor,
  SPEC_TYPE_FLAG,
  SPEED_TEST_PROMPT,
  speculationModes,
  nativeContextFor,
  splitArgs,
  supportedVariants,
  touchSlotFile,
  wantsKvCacheQuant,
  wantsMoeOffload,
  type EngineInstallProgress,
  type FreeMemory,
  type GpuInfo,
  type KvCacheQuant,
  type LoadPlan,
  type InstalledEngine,
  type MemoryBudget,
  type ModelFit,
  type ModelInfo,
  type MoeOffloadSetting,
  type NativeEngineVariant,
  type NativeLoadOptions,
  type NativeModelFile,
  type NativeServerState,
  type SpeculationMode,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';

function isMemoryError(text: string): boolean {
  return /out of memory|failed to allocate|alloc(ate|ation)? failed|cudaMalloc|not enough memory|insufficient memory|ErrorOutOfDeviceMemory|unable to allocate/i.test(
    text
  );
}

/** Per-load choices; whatever is missing comes from Settings. */
export type NativeLoadOverrides = Partial<Omit<NativeLoadOptions, 'moeCacheFit' | 'speculation'>> & {
  moeOffload?: MoeOffloadSetting;
  speculation?: SpeculationMode;
  /** Load even if the memory shared with the GPU looks too small (the user confirmed it) */
  allowLowMemory?: boolean;
};

/** A model as Settings shows it. */
export type NativeModelListing = NativeModelFile & {
  fit?: ModelFit;
  /** Context used unless the user picks one; depends on the memory free right now */
  defaultContextLength: number;
  memoryShort?: LoadPlan['short'];
};

/** One option of "Compare speed". */
export interface SpeedResult {
  mode: SpeculationMode;
  tokensPerSecond?: number;
  draftTokens?: number;
  draftAcceptedTokens?: number;
  error?: string;
}

export interface NativeJob {
  id: string;
  kind: 'engine' | 'download' | 'compare';
  /** `compare` jobs: the model measured and the results so far */
  modelId?: string;
  results?: SpeedResult[];
  label: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  message: string;
  received?: number;
  total?: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

const UNLOAD_SLOT_SAVE_TIMEOUT_MS = 5_000;

/** The helper model (`native-helper-service.ts`), which gives way to the main one. Neither method throws. */
export interface NativeHelperHook {
  /** Frees the helper's memory and keeps it unloaded until the returned function is called. */
  beforeMainLoad(): Promise<() => void>;
  close(): Promise<void>;
}

/**
 * AgenticDeck's built-in "lightweight LM Studio": installs llama.cpp, finds GGUF
 * models, downloads more from Hugging Face and runs one model at a time.
 */
export class NativeModelService {
  readonly server = new NativeModelServer();
  private gpu: Promise<GpuInfo> | null = null;
  private nvidia: Promise<GpuInfo | null> | null = null;
  private jobs = new Map<string, NativeJob>();
  private controllers = new Map<string, AbortController>();
  private loadLock: Promise<unknown> = Promise.resolve();
  private lastLoadNote: string | undefined;
  /** Speculation the saved settings asked for when the current model loaded: a change reloads it. */
  private loadedSpeculation: SpeculationMode = 'off';
  private activeSlotKey: string | null = null;
  private activeSlotFilename: string | null = null;
  private slotsEndpointDisabled = false;
  private slotQueue: Promise<unknown> = Promise.resolve();
  private comparison: AbortController | null = null;
  private closing = false;
  /** Free RAM right now; tests replace it. */
  readAvailableRam: () => Promise<number | undefined> = readAvailableRam;

  /** Set by the helper service, if there is one. */
  helper: NativeHelperHook | null = null;

  constructor(private db: LocalCodeDatabase) {}

  /** Looked up once; calls made meanwhile share the same lookup. */
  async getGpu(): Promise<GpuInfo> {
    this.gpu ??= detectGpu(this.getNvidia());
    return this.gpu;
  }

  /** The NVIDIA card, if any, without waiting for the slower AMD lookup. */
  getNvidia(): Promise<GpuInfo | null> {
    this.nvidia ??= detectNvidia();
    return this.nvidia;
  }

  /** The llama.cpp variant in use: the one chosen in Settings, else the recommended one. */
  async selectedVariant(): Promise<NativeEngineVariant> {
    const chosen = this.db.getSettings().nativeEngineVariant;
    if (chosen && supportedVariants().includes(chosen)) return chosen;
    return recommendedVariant(await this.getGpu());
  }

  async modelDirs(): Promise<string[]> {
    return getDefaultModelDirs(this.db.getSettings().nativeModelDirs ?? []);
  }

  async listModels(): Promise<NativeModelFile[]> {
    return scanNativeModels(await this.modelDirs());
  }

  /** What a model can use here: the engine in use decides whether the GPU counts. */
  async memory(): Promise<MemoryBudget> {
    const variant = (await this.activeEngine())?.variant ?? (await this.selectedVariant());
    return memoryBudget(await this.getGpu(), os.totalmem(), variant);
  }

  /** Memory a load could use right now; undefined where the system doesn't tell. */
  private async free(): Promise<FreeMemory | undefined> {
    const available = await this.readAvailableRam();
    if (available === undefined) return undefined;
    const variant = (await this.activeEngine())?.variant ?? (await this.selectedVariant());
    return freeMemory(await this.getGpu(), variant, available, os.totalmem());
  }

  /** `free()` as if the loaded model were already unloaded, which the next load does first. */
  private async freeForNextLoad(models: NativeModelFile[]): Promise<FreeMemory | undefined> {
    const free = await this.free();
    const state = this.server.getState();
    const loaded = state.status === 'loaded' ? models.find((m) => m.id === state.modelId) : undefined;
    if (!free?.shared || !loaded) return free;
    const loadedKvQuant: 'f16' | 'q8_0' = state.options?.kvCacheQuant === 'q8_0' ? 'q8_0' : 'f16';
    return { ...free, bytes: free.bytes + loadBytes(loaded, state.contextLength ?? 0, loadedKvQuant) };
  }

  /** Whether saved settings + installed engine will use q8_0 KV cache (for memory estimates). */
  private async savedKvQuant(): Promise<'f16' | 'q8_0'> {
    const s = this.db.getSettings();
    const engine = await this.activeEngine();
    if (!engine) return 'f16';
    const wanted = wantsKvCacheQuant({
      setting: s.kvCacheQuant ?? 'auto',
      flashAttention: s.nativeFlashAttention ?? 'auto',
      extraArgs: splitArgs(s.nativeExtraArgs ?? ''),
    });
    return wanted && engineSupportsKvCache(await engineFlags(engine)) ? 'q8_0' : 'f16';
  }

  /** The context this model would load with by itself, and whether memory is too short for it. */
  private savedPlan(model: NativeModelFile, free: FreeMemory | undefined, kvQuant: 'f16' | 'q8_0' = 'f16'): LoadPlan {
    const s = this.db.getSettings();
    const wanted = nativeContextFor(model, s.nativeModelContext, s.nativeContextLength ?? 16384);
    return planLoad(model, wanted, Boolean(s.nativeModelContext?.[model.id]), free, kvQuant);
  }

  /** Library plus hints about where each model would run and with what context (Settings → Local models). */
  async listModelsWithFit(): Promise<NativeModelListing[]> {
    const budget = await this.memory();
    const models = await this.listModels();
    const free = await this.freeForNextLoad(models);
    const kvQuant = await this.savedKvQuant();
    const fallback = this.db.getSettings().nativeContextLength ?? 16384;
    return models.map((m) => {
      const plan = planLoad(m, nativeContextFor(m, undefined, fallback), false, free, kvQuant);
      return {
        ...m,
        fit: modelFit(m.sizeBytes, isMoeModel(m), budget, {
          contextLength: plan.contextLength,
          contextBytesPerToken: m.contextBytesPerToken,
          kvCacheQuant: kvQuant,
        }),
        defaultContextLength: plan.contextLength,
        memoryShort: plan.short,
      };
    });
  }

  /** Library as chat-picker entries (same shape as LM Studio's model list). */
  async listModelInfos(): Promise<{ connected: boolean; models: ModelInfo[]; error?: string }> {
    const settings = this.db.getSettings();
    const state = this.server.getState();
    const files = await this.listModels();
    const free = await this.freeForNextLoad(files);
    const kvQuant = await this.savedKvQuant();
    const models = files.map<ModelInfo>((m) => {
      const loaded = state.status === 'loaded' && state.modelId === m.id;
      return {
        id: m.id,
        name: m.name,
        provider: 'native',
        state: loaded ? 'loaded' : 'not-loaded',
        contextLength:
          loaded && state.contextLength
            ? state.contextLength
            : this.savedPlan(m, free, kvQuant).contextLength,
        maxContextLength: m.maxContextLength,
        quantization: m.quantization,
        architecture: m.architecture,
        vision: Boolean(m.mmprojPath) && ((loaded ? state.options?.useMmproj : settings.nativeUseMmproj) ?? true),
      };
    });
    models.sort((a, b) => (a.state === 'loaded' ? -1 : 0) - (b.state === 'loaded' ? -1 : 0));
    const engine = await this.activeEngine();
    return {
      connected: Boolean(engine),
      models,
      error: engine ? undefined : 'The built-in engine is not installed yet. Open Settings → Local models to install it.',
    };
  }

  /** Installed engine for the selected variant, falling back to any installed build. */
  async activeEngine(): Promise<InstalledEngine | null> {
    const preferred = await getInstalledEngine(await this.selectedVariant());
    if (preferred) return preferred;
    return (await listInstalledEngines())[0] ?? null;
  }

  async status() {
    const gpu = await this.getGpu();
    return {
      platform: `${process.platform}/${process.arch}`,
      gpu,
      memory: await this.memory(),
      supportedVariants: supportedVariants(),
      recommendedVariant: recommendedVariant(gpu),
      selectedVariant: await this.selectedVariant(),
      engines: await listInstalledEngines(),
      speculationSupported: await this.speculationSupported(),
      server: this.stateWithNote(),
      jobs: [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 12),
      modelDirs: await this.modelDirs(),
    };
  }

  /** Server state plus the note from the last load (e.g. context was reduced to fit memory). */
  stateWithNote(): NativeServerState {
    const state = this.server.getState();
    return state.status === 'loaded' && this.lastLoadNote ? { ...state, note: this.lastLoadNote } : state;
  }

  getLogs(): string[] {
    return this.server.getLogs();
  }

  private loadOptions(model: NativeModelFile, overrides: NativeLoadOverrides = {}): NativeLoadOptions {
    const s = this.db.getSettings();
    const contextLength = overrides.contextLength
      ? nativeContextFor(model, { [model.id]: overrides.contextLength }, s.nativeContextLength)
      : nativeContextFor(model, s.nativeModelContext, s.nativeContextLength ?? 16384);
    return {
      contextLength,
      gpuLayers: overrides.gpuLayers ?? s.nativeGpuLayers ?? -1,
      flashAttention: overrides.flashAttention ?? s.nativeFlashAttention ?? 'auto',
      kvCacheQuant: overrides.kvCacheQuant ?? s.kvCacheQuant ?? 'auto',
      useMmproj: overrides.useMmproj ?? s.nativeUseMmproj ?? true,
      extraArgs: overrides.extraArgs ?? splitArgs(s.nativeExtraArgs ?? ''),
    };
  }

  /** Whether to pass `-ctk q8_0 -ctv q8_0`: wanted for this load and known to the installed engine. */
  private async useKvCacheQ8(
    engine: InstalledEngine,
    opts: NativeLoadOptions,
    setting: KvCacheQuant | undefined
  ): Promise<boolean> {
    const wanted = wantsKvCacheQuant({
      setting: setting ?? this.db.getSettings().kvCacheQuant ?? 'auto',
      flashAttention: opts.flashAttention,
      extraArgs: opts.extraArgs,
    });
    return wanted && engineSupportsKvCache(await engineFlags(engine));
  }

  /** Whether to pass `--moe-cache-fit`: wanted for this model and known to the installed engine. */
  private async useMoeCacheFit(
    engine: InstalledEngine,
    model: NativeModelFile,
    opts: NativeLoadOptions,
    setting: MoeOffloadSetting | undefined
  ): Promise<boolean> {
    const wanted = wantsMoeOffload({
      setting: setting ?? this.db.getSettings().nativeMoeOffload ?? 'auto',
      variant: engine.variant,
      model,
      gpuLayers: opts.gpuLayers,
      extraArgs: opts.extraArgs,
    });
    return wanted && (await engineFlags(engine)).has(MOE_FIT_FLAG);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.loadLock.then(fn, fn);
    this.loadLock = run.catch(() => {});
    return run;
  }

  /** Runs a main-model load with the helper model out of memory. */
  private async withoutHelper<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.helper?.beforeMainLoad();
    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  private withSlotLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.slotQueue.then(fn, fn);
    this.slotQueue = run.catch(() => {});
    return run;
  }

  private resetSlotState(): void {
    this.activeSlotKey = null;
    this.activeSlotFilename = null;
    this.slotsEndpointDisabled = false;
  }

  private activeSlotContext(sessionId: string): {
    baseUrl: string;
    dir: string;
    filename: string;
    key: string;
  } | null {
    if (this.slotsEndpointDisabled) return null;
    const state = this.server.getState();
    if (state.status !== 'loaded' || !state.baseUrl || !state.modelId) return null;
    const dir = state.options?.slotSavePath;
    if (!dir) return null;
    const kvQuant: 'f16' | 'q8_0' = state.options?.kvCacheQuant === 'q8_0' ? 'q8_0' : 'f16';
    const contextLength = state.contextLength ?? state.options?.contextLength ?? 0;
    const engineTag = state.engineTag ?? 'unknown';
    const filename = slotFilenameFor({
      sessionId,
      modelId: state.modelId,
      kvQuant,
      contextLength,
      engineTag,
    });
    const key = `${sessionId}\0${state.modelId}\0${kvQuant}\0${contextLength}\0${engineTag}`;
    return { baseUrl: state.baseUrl, dir, filename, key };
  }

  private async saveSlotBestEffort(
    baseUrl: string,
    dir: string,
    filename: string,
    timeoutMs?: number
  ): Promise<void> {
    try {
      const res = await saveSlot(baseUrl, filename, timeoutMs ? { timeoutMs } : undefined);
      if (res.unsupported) {
        this.slotsEndpointDisabled = true;
        return;
      }
      if (res.ok) {
        await touchSlotFile(dir, filename);
        await pruneSlotCache(dir, slotCacheMaxBytes(), filename);
      }
    } catch {
      // Best-effort KV slot persistence; never fail a turn or shutdown.
    }
  }

  private async saveCurrentSlotBeforeStop(): Promise<void> {
    await this.withSlotLock(async () => {
      if (this.slotsEndpointDisabled || !this.activeSlotFilename) return;
      const state = this.server.getState();
      const dir = state.options?.slotSavePath;
      if (state.status !== 'loaded' || !state.baseUrl || !dir) return;
      await this.saveSlotBestEffort(state.baseUrl, dir, this.activeSlotFilename, UNLOAD_SLOT_SAVE_TIMEOUT_MS);
    });
  }

  /**
   * Ensures slot 0 holds `sessionId`'s KV cache if slot caching is active on the running server.
   * No-op when already active, saves the previous session's slot before restoring the new one.
   */
  async prepareSlotForSession(sessionId: string): Promise<void> {
    await this.withSlotLock(async () => {
      const ctx = this.activeSlotContext(sessionId);
      if (!ctx) return;
      if (this.activeSlotFilename === ctx.filename) return;
      if (this.activeSlotFilename) {
        await this.saveSlotBestEffort(ctx.baseUrl, ctx.dir, this.activeSlotFilename);
      }
      const exists = await fs
        .stat(path.join(ctx.dir, ctx.filename))
        .then((s) => s.isFile())
        .catch(() => false);
      if (exists) {
        const res = await restoreSlot(ctx.baseUrl, ctx.filename);
        if (res.unsupported) {
          this.slotsEndpointDisabled = true;
          return;
        }
        if (res.ok) {
          await touchSlotFile(ctx.dir, ctx.filename);
        }
      }
      this.activeSlotKey = ctx.key;
      this.activeSlotFilename = ctx.filename;
    });
  }

  /** Best-effort save of `sessionId`'s active slot and LRU cache pruning. Never throws. */
  async saveActiveSlot(sessionId: string): Promise<void> {
    await this.withSlotLock(async () => {
      const ctx = this.activeSlotContext(sessionId);
      if (!ctx) return;
      await this.saveSlotBestEffort(ctx.baseUrl, ctx.dir, ctx.filename);
    });
  }

  /** Clears in-memory slot tracking (used for `readOnly` reviews, `/btw`, and `compareSpeed`). */
  markSlotDirty(): void {
    this.activeSlotKey = null;
    this.activeSlotFilename = null;
  }

  /** Removes persisted KV-cache slot files belonging to `sessionId` (best-effort). */
  async deleteSessionSlots(sessionId: string): Promise<void> {
    await this.withSlotLock(async () => {
      if (this.activeSlotKey?.startsWith(`${sessionId}\0`)) {
        this.activeSlotKey = null;
        this.activeSlotFilename = null;
      }
      try {
        await removeSessionSlots(getKvSlotsDir(), sessionId);
      } catch {
        // Best-effort cleanup; never block session deletion.
      }
    });
  }

  private async speculationSupported(): Promise<boolean> {
    const engine = await this.activeEngine();
    return Boolean(engine && (await engineFlags(engine)).has(SPEC_TYPE_FLAG));
  }

  /** `wanted` if this model, engine and extra arguments allow it, else `off`. */
  private async usableSpeculation(
    engine: InstalledEngine,
    model: NativeModelFile,
    extraArgs: string[],
    wanted: SpeculationMode
  ): Promise<SpeculationMode> {
    if (wanted === 'off' || controlsSpeculation(extraArgs) || !speculationModes(model).includes(wanted)) return 'off';
    return (await engineFlags(engine)).has(SPEC_TYPE_FLAG) ? wanted : 'off';
  }

  /** What the saved settings ask for, for this model. */
  private async savedSpeculation(engine: InstalledEngine, model: NativeModelFile): Promise<SpeculationMode> {
    const wanted = this.db.getSettings().nativeModelSpeculation?.[model.id] ?? 'off';
    return this.usableSpeculation(engine, model, this.loadOptions(model).extraArgs, wanted);
  }

  /** Whether the loaded model's speculation setting changed since it was loaded. */
  private async speculationChanged(model: NativeModelFile | undefined): Promise<boolean> {
    const engine = await this.activeEngine();
    if (!engine || !model) return false;
    return (await this.savedSpeculation(engine, model)) !== this.loadedSpeculation;
  }

  async load(modelId: string, overrides: NativeLoadOverrides = {}): Promise<NativeServerState> {
    this.cancelComparison('Stopped because another model load was requested.');
    return this.withLock(() => this.loadUnlocked(modelId, overrides));
  }

  /**
   * Lowers `opts.contextLength` to what the free memory allows and returns the context to compare the
   * result with (a lowered default needs no note). Throws rather than exhaust memory shared with the GPU.
   */
  private async fitToMemory(
    model: NativeModelFile,
    opts: NativeLoadOptions,
    overrides: NativeLoadOverrides,
    kvQuant: 'f16' | 'q8_0' = 'f16'
  ): Promise<number> {
    // The model being replaced gives its memory back first, so the reading is right
    if ((await this.free())?.shared) {
      await this.saveCurrentSlotBeforeStop();
      this.resetSlotState();
      await this.server.unload();
    }
    const free = await this.free();
    const chosen = Boolean(overrides.contextLength || this.db.getSettings().nativeModelContext?.[model.id]);
    const projector =
      opts.useMmproj && model.mmprojPath ? await fs.stat(model.mmprojPath).then((s) => s.size, () => 0) : 0;
    const wanted = opts.contextLength;
    const plan = planLoad({ ...model, sizeBytes: model.sizeBytes + projector }, wanted, chosen, free, kvQuant);
    if (plan.short && !overrides.allowLowMemory) {
      const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
      throw new Error(
        `Not enough free memory for ${model.name}: it needs about ${gb(plan.short.neededBytes)} and ` +
          `${gb(plan.short.freeBytes)} can be used now. Close other programs or choose a smaller model.`
      );
    }
    opts.contextLength = plan.contextLength;
    return chosen ? wanted : plan.contextLength;
  }

  private loadUnlocked(
    modelId: string,
    overrides: NativeLoadOverrides = {},
    signal?: AbortSignal
  ): Promise<NativeServerState> {
    return this.withoutHelper(() => this.loadWithRetries(modelId, overrides, signal));
  }

  private async loadWithRetries(
    modelId: string,
    overrides: NativeLoadOverrides,
    signal?: AbortSignal
  ): Promise<NativeServerState> {
    const engine = await this.activeEngine();
    if (!engine) {
      throw new Error('The built-in llama.cpp engine is not installed. Open Settings → Local models and click Install.');
    }
    const model = (await this.listModels()).find((m) => m.id === modelId);
    if (!model) throw new Error(`Model "${modelId}" was not found in the native model folders.`);
    const opts = this.loadOptions(model, overrides);
    const wantedKvQ8 = await this.useKvCacheQ8(engine, opts, overrides.kvCacheQuant);
    const requestedContext = await this.fitToMemory(model, opts, overrides, wantedKvQ8 ? 'q8_0' : 'f16');
    const saved = await this.savedSpeculation(engine, model);
    // Checked against this load's own extra arguments, which a manual load may override
    const speculation = await this.usableSpeculation(
      engine,
      model,
      opts.extraArgs,
      overrides.speculation ?? this.db.getSettings().nativeModelSpeculation?.[model.id] ?? 'off'
    );
    const wantedMoe = await this.useMoeCacheFit(engine, model, opts, overrides.moeOffload);
    const flags = await engineFlags(engine);
    const wantedSlotSave = engineSupportsSlotSave(flags) && !controlsSlotSave(opts.extraArgs);
    const wantedSlotsEndpoint = wantedSlotSave && engineSupportsSlots(flags);
    const wantedCacheReuse = engineSupportsCacheReuse(flags) && !controlsCacheReuse(opts.extraArgs);
    let useMoe = wantedMoe;
    let useKvQ8 = wantedKvQ8;
    let useSpeculation = speculation !== 'off';
    let useCacheReuse = wantedCacheReuse;
    let useSlotSave = wantedSlotSave;
    let moeError = '';
    let kvError = '';
    let speculationError = '';
    let cacheReuseError = '';
    let slotSaveError = '';
    await this.saveCurrentSlotBeforeStop();
    // Failed loads drop optional flags first (--cache-reuse, --slot-save-path, MoE offloading, q8_0 KV cache,
    // then speculation), then, when memory is short, halve the context (down to 8K)
    for (;;) {
      opts.moeCacheFit = useMoe;
      opts.kvCacheQuant = useKvQ8 ? 'q8_0' : 'f16';
      opts.speculation = useSpeculation && speculation !== 'off' ? speculation : undefined;
      opts.slotSavePath = useSlotSave ? getKvSlotsDir() : undefined;
      opts.enableSlotsEndpoint = useSlotSave && wantedSlotsEndpoint;
      opts.cacheReuse = useCacheReuse ? DEFAULT_CACHE_REUSE_MIN : undefined;
      signal?.throwIfAborted();
      try {
        const state = await this.server.load(engine, model, { ...opts });
        this.resetSlotState();
        this.loadedSpeculation = saved;
        this.lastLoadNote =
          [
            wantedCacheReuse && !useCacheReuse
              ? `Loading with KV-cache reuse (--cache-reuse) failed (${cacheReuseError}), so ${model.name} was loaded without it.`
              : undefined,
            wantedSlotSave && !useSlotSave
              ? `Loading with KV-cache disk slots (--slot-save-path) failed (${slotSaveError}), so ${model.name} was loaded without them.`
              : undefined,
            wantedMoe && !useMoe
              ? `Loading with automatic MoE offloading failed (${moeError}), so ${model.name} was loaded without it.`
              : undefined,
            wantedKvQ8 && !useKvQ8
              ? `Loading with q8_0 KV-cache quantization failed (${kvError}), so ${model.name} was loaded with full-precision (f16) KV cache instead.`
              : undefined,
            speculation !== 'off' && !useSpeculation
              ? `Loading with speculative decoding failed (${speculationError}), so ${model.name} was loaded without it.`
              : undefined,
            opts.contextLength < requestedContext
              ? `Not enough memory for the requested context, so ${model.name} was loaded with ${opts.contextLength.toLocaleString('en-US')} tokens instead.`
              : undefined,
          ]
            .filter(Boolean)
            .join(' ') || undefined;
        return { ...state, note: this.lastLoadNote };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (useCacheReuse) {
          useCacheReuse = false;
          cacheReuseError = msg.slice(0, 200);
          continue;
        }
        if (useSlotSave) {
          useSlotSave = false;
          slotSaveError = msg.slice(0, 200);
          continue;
        }
        if (useMoe) {
          useMoe = false;
          moeError = msg.slice(0, 200);
          continue;
        }
        if (useKvQ8) {
          useKvQ8 = false;
          kvError = msg.slice(0, 200);
          continue;
        }
        const memory = isMemoryError(msg + ' ' + this.server.getLogs().slice(-40).join(' '));
        // n-gram drafting needs next to no memory, so a memory error is not its fault
        if (useSpeculation && (!memory || speculation === 'mtp')) {
          useSpeculation = false;
          useMoe = wantedMoe;
          speculationError = msg.slice(0, 200);
          continue;
        }
        if (opts.contextLength <= 8192 || !memory) throw err;
        opts.contextLength = Math.max(8192, Math.floor(opts.contextLength / 2 / 1024) * 1024);
      }
    }
  }

  /**
   * Makes sure a model is ready for a chat turn: keeps the loaded one when it matches,
   * otherwise (re)loads the requested model. Without a request, uses whatever is loaded.
   */
  async ensureLoaded(
    requestedId?: string | null,
    onLoadStart?: (info: { model: NativeModelFile; reason: 'not_loaded' | 'switching' }) => void
  ): Promise<NativeServerState> {
    this.cancelComparison('Stopped because a chat turn needed the model.');
    return this.withLock(async () => {
      const state = this.server.getState();
      const models = await this.listModels();
      const reason = state.status === 'loaded' ? 'switching' : 'not_loaded';
      const requested = requestedId ? models.find((m) => m.id === requestedId) : undefined;
      if (requested) {
        if (this.server.isLoaded(requested.id) && !(await this.speculationChanged(requested))) return state;
        onLoadStart?.({ model: requested, reason });
        return this.loadUnlocked(requested.id);
      }
      if (state.status === 'loaded') {
        const current = models.find((m) => m.id === state.modelId);
        if (!current || !(await this.speculationChanged(current))) return state;
        onLoadStart?.({ model: current, reason });
        return this.loadUnlocked(current.id);
      }
      const fallback = models[0];
      if (!fallback) {
        throw new Error('No GGUF models found. Download one in Settings → Local models, or add a model folder.');
      }
      onLoadStart?.({ model: fallback, reason });
      return this.loadUnlocked(fallback.id);
    });
  }

  async unload(): Promise<void> {
    this.cancelComparison('Stopped because the model was unloaded.');
    await this.withLock(async () => {
      await this.saveCurrentSlotBeforeStop();
      this.resetSlotState();
      await this.server.unload();
    });
  }

  private cancelComparison(reason: string): void {
    // A string reason becomes the cancelled job's message
    this.comparison?.abort(reason);
  }

  /**
   * "Compare speed": loads the model once per speculation option, times the same short
   * edit on each, then puts the engine back as it was. Loads, unloads and chat turns
   * cancel it; the caller refuses to start it while a turn is running.
   */
  async compareSpeed(modelId: string, turnRunning: () => boolean = () => false): Promise<NativeJob> {
    if (this.comparison) throw new Error('A speed comparison is already running.');
    const engine = await this.activeEngine();
    if (!engine) throw new Error('The built-in llama.cpp engine is not installed.');
    const model = (await this.listModels()).find((m) => m.id === modelId);
    if (!model) throw new Error(`Model "${modelId}" was not found in the native model folders.`);
    if (controlsSpeculation(this.loadOptions(model).extraArgs)) {
      throw new Error('Your extra llama-server arguments already set up speculative decoding (--spec-*).');
    }
    if (!(await engineFlags(engine)).has(SPEC_TYPE_FLAG)) {
      throw new Error('The installed engine does not support speculative decoding. Reinstall it to update.');
    }
    // Checked after the last await: a turn starting from here on cancels the comparison
    if (turnRunning()) throw new Error('Wait for the local-model chat turn to finish before comparing speeds.');
    if (this.comparison) throw new Error('A speed comparison is already running.');

    const controller = new AbortController();
    this.comparison = controller;
    const job = this.startJob(
      'compare',
      `Speed comparison: ${model.name}`,
      (j, signal) =>
        this.withLock(() => this.withoutHelper(() => this.runComparison(j, engine, model, signal))).finally(() => {
          if (this.comparison === controller) this.comparison = null;
        }),
      controller
    );
    job.modelId = model.id;
    return job;
  }

  private async runComparison(
    job: NativeJob,
    engine: InstalledEngine,
    model: NativeModelFile,
    signal: AbortSignal
  ): Promise<string> {
    signal.throwIfAborted();
    const before = this.server.getState();
    const beforeNote = this.lastLoadNote;
    const beforeSpeculation = this.loadedSpeculation;
    this.markSlotDirty();
    // Unloading is what interrupts a load in progress
    const interrupt = () => void this.server.unload();
    signal.addEventListener('abort', interrupt);
    const results: SpeedResult[] = [];
    job.results = results;
    try {
      for (const mode of speculationModes(model)) {
        signal.throwIfAborted();
        job.message = `Loading ${model.name} (${results.length + 1} of ${speculationModes(model).length})…`;
        try {
          await this.loadUnlocked(model.id, { speculation: mode }, signal);
          signal.throwIfAborted();
          if (mode !== 'off' && this.server.getState().options?.speculation !== mode) {
            throw new Error('The model could not be loaded with this option.');
          }
          job.message = `Measuring ${results.length + 1} of ${speculationModes(model).length}…`;
          results.push({ mode, ...(await this.measureSpeed(model.id, signal)) });
        } catch (err) {
          signal.throwIfAborted();
          results.push({ mode, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
        }
      }
    } finally {
      signal.removeEventListener('abort', interrupt);
      job.message = 'Restoring the previous model state…';
      const previous =
        before.status === 'loaded' && !this.closing
          ? (await this.listModels()).find((m) => m.id === before.modelId)
          : undefined;
      if (previous && before.options) {
        await this.server.load(engine, previous, before.options);
        this.resetSlotState();
        this.lastLoadNote = beforeNote;
        this.loadedSpeculation = beforeSpeculation;
      } else {
        await this.server.unload();
        this.resetSlotState();
        this.lastLoadNote = undefined;
      }
    }
    if (!results.some((r) => r.tokensPerSecond)) throw new Error(results[0]?.error ?? 'No speed was measured.');
    return 'Speed comparison finished.';
  }

  private async measureSpeed(modelId: string, signal: AbortSignal): Promise<Omit<SpeedResult, 'mode'>> {
    const client = new LMStudioClient({
      baseUrl: this.server.getState().baseUrl ?? 'http://127.0.0.1:9',
      templateThinkingToggle: true,
    });
    const { timings } = await client.streamChat({
      model: modelId,
      messages: [{ role: 'user', content: SPEED_TEST_PROMPT }],
      temperature: 0,
      maxTokens: 600,
      reasoningEffort: 'none',
      signal,
    });
    if (!timings?.predictedTokens || !timings.predictedMs) throw new Error('The engine reported no speed.');
    return {
      tokensPerSecond: (timings.predictedTokens / timings.predictedMs) * 1000,
      draftTokens: timings.draftTokens,
      draftAcceptedTokens: timings.draftAcceptedTokens,
    };
  }

  private startJob(
    kind: NativeJob['kind'],
    label: string,
    run: (job: NativeJob, signal: AbortSignal) => Promise<string>,
    controller = new AbortController()
  ): NativeJob {
    const job: NativeJob = { id: `job_${crypto.randomUUID().slice(0, 8)}`, kind, label, status: 'running', message: 'Starting…', startedAt: Date.now() };
    this.jobs.set(job.id, job);
    this.controllers.set(job.id, controller);
    void run(job, controller.signal)
      .then((msg) => {
        job.status = 'done';
        job.message = msg;
      })
      .catch((err: Error) => {
        const { aborted, reason } = controller.signal;
        job.status = aborted ? 'cancelled' : 'error';
        job.error = aborted ? undefined : err.message;
        job.message = aborted ? (typeof reason === 'string' ? reason : 'Cancelled.') : err.message;
      })
      .finally(() => {
        job.finishedAt = Date.now();
        this.controllers.delete(job.id);
      });
    return job;
  }

  cancelJob(id: string): boolean {
    const c = this.controllers.get(id);
    if (!c) return false;
    c.abort();
    return true;
  }

  installEngine(variant: NativeEngineVariant): NativeJob {
    if ([...this.jobs.values()].some((j) => j.kind === 'engine' && j.status === 'running')) {
      throw new Error('An engine install is already running.');
    }
    if (!supportedVariants().includes(variant)) throw new Error(`The ${variant} build is not available on this platform.`);
    const comparing = this.comparison !== null;
    this.cancelComparison('Stopped because the engine is being installed.');
    return this.startJob('engine', `llama.cpp (${variant})`, async (job, signal) => {
      if (comparing) await this.loadLock;
      // A running server locks its binaries on Windows; stop it before replacing them
      if (this.server.getState().engineVariant === variant) await this.unload();
      const info = await installEngine(variant, {
        signal,
        onProgress: (p: EngineInstallProgress) => {
          job.message = p.message;
          job.received = p.received;
          job.total = p.total;
        },
      });
      return `llama.cpp ${info.tag} (${variant}) installed.`;
    });
  }

  async removeEngine(variant: NativeEngineVariant): Promise<void> {
    if (this.comparison) {
      this.cancelComparison('Stopped because the engine was removed.');
      await this.loadLock;
    }
    if (this.server.getState().engineVariant === variant) await this.unload();
    await removeEngine(variant);
  }

  downloadFromHf(repo: string, filePath: string): NativeJob {
    return this.startJob('download', `${repo}/${filePath.split('/').pop()}`, async (job, signal) => {
      job.message = 'Looking up file…';
      const files = await listHfGgufFiles(repo, signal);
      const file = files.find((f) => f.path === filePath || f.parts.includes(filePath));
      if (!file) throw new Error(`${filePath} is not a GGUF file in ${repo}.`);
      job.total = file.size;
      job.message = `Downloading ${filePath.split('/').pop()}`;
      const dest = await downloadHfGguf(repo, file, {
        signal,
        onProgress: (p) => {
          job.received = p.received;
          if (p.total) job.total = p.total;
        },
      });
      return `Saved to ${dest}`;
    });
  }

  /** Downloads the embedding model used by search by meaning (kept out of the chat model folders). */
  downloadEmbeddingModel(dest: string): NativeJob {
    const running = [...this.jobs.values()].find((j) => j.label === EMBEDDING_MODEL.name && j.status === 'running');
    if (running) return running;
    return this.startJob('download', EMBEDDING_MODEL.name, async (job, signal) => {
      job.total = EMBEDDING_MODEL.sizeBytes;
      job.message = `Downloading ${EMBEDDING_MODEL.fileName}`;
      await downloadToFile(EMBEDDING_MODEL.url, dest, {
        sha256: EMBEDDING_MODEL.sha256,
        signal,
        onProgress: (p) => {
          job.received = p.received;
          if (p.total) job.total = p.total;
        },
      });
      return `Saved to ${dest}`;
    });
  }

  getJob(id: string): NativeJob | undefined {
    return this.jobs.get(id);
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const c of this.controllers.values()) c.abort();
    await this.helper?.close();
    await this.saveCurrentSlotBeforeStop();
    this.resetSlotState();
    await this.server.unload();
  }
}
