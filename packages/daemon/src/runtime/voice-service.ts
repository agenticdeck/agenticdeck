import crypto from 'node:crypto';
import {
  downloadWhisperModel,
  getInstalledWhisperEngine,
  installWhisperEngine,
  listInstalledWhisperEngines,
  listWhisperModels,
  normalizeVoiceLanguage,
  parseWavHeader,
  removeWhisperEngine,
  removeWhisperModel,
  transcribeWithServer,
  WHISPER_LANGUAGES,
  WHISPER_MODEL_CATALOG,
  WhisperServer,
  whisperRecommendedVariant,
  whisperSupportedVariants,
  type InstalledWhisperEngine,
  type WhisperEngineVariant,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { NativeJob, NativeModelService } from './native-service.js';

/** Error with the HTTP status the route should answer with. */
export class VoiceError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 413 | 502) {
    super(message);
  }
}

/** Upper limit for one recording (16 kHz mono 16-bit ≈ 32 KB/s, so about 13 minutes). */
export const MAX_VOICE_BYTES = 25 * 1024 * 1024;

/** GPUs with less VRAM than this run whisper on CPU while a built-in chat model is loaded ('auto'). */
const SMALL_GPU_MIB = 12 * 1024;

/**
 * Voice input: installs whisper.cpp and speech models, starts `whisper-server` on first use
 * (killed on daemon close) and turns recorded WAV audio into text.
 */
export class VoiceService {
  readonly server = new WhisperServer();
  private jobs = new Map<string, NativeJob>();
  private controllers = new Map<string, AbortController>();
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private db: LocalCodeDatabase,
    private native: NativeModelService
  ) {}

  /** External whisper-server (e.g. one the user already runs); skips the built-in engine. */
  private externalUrl(): string | undefined {
    return process.env.LOCAL_CODE_WHISPER_URL?.trim() || undefined;
  }

  async recommendedVariant(): Promise<WhisperEngineVariant | null> {
    return whisperRecommendedVariant((await this.native.getNvidia()) !== null);
  }

  async selectedVariant(): Promise<WhisperEngineVariant | null> {
    const chosen = this.db.getSettings().voiceEngineVariant;
    if (chosen && whisperSupportedVariants().includes(chosen)) return chosen;
    return this.recommendedVariant();
  }

  async activeEngine(): Promise<InstalledWhisperEngine | null> {
    const v = await this.selectedVariant();
    const preferred = v ? await getInstalledWhisperEngine(v) : null;
    return preferred ?? (await listInstalledWhisperEngines())[0] ?? null;
  }

  async status() {
    const supported = whisperSupportedVariants();
    const installed = await listWhisperModels();
    const installedIds = new Set(installed.map((m) => m.id));
    const models = [
      ...WHISPER_MODEL_CATALOG.map((m) => ({ ...m, installed: installedIds.has(m.id) })),
      ...installed
        .filter((m) => !WHISPER_MODEL_CATALOG.some((c) => c.id === m.id))
        .map((m) => ({ id: m.id, label: m.id, size: m.size, speed: 'unknown' as const, note: 'Added by hand.', installed: true })),
    ];
    const engines = await listInstalledWhisperEngines();
    const external = this.externalUrl();
    return {
      platform: `${process.platform}/${process.arch}`,
      supported: supported.length > 0 || Boolean(external),
      unsupportedReason:
        supported.length > 0 || external
          ? undefined
          : `whisper.cpp publishes no prebuilt whisper-server for ${process.platform}/${process.arch}.`,
      supportedVariants: supported,
      recommendedVariant: await this.recommendedVariant(),
      selectedVariant: await this.selectedVariant(),
      engines,
      models,
      languages: WHISPER_LANGUAGES,
      server: this.server.getState(),
      jobs: [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 8),
      externalUrl: external,
      ready: Boolean(external) || (engines.length > 0 && installed.length > 0),
    };
  }

  /** GPU or CPU for whisper, following the `voiceDevice` setting. */
  async useGpu(variant: WhisperEngineVariant): Promise<boolean> {
    if (variant === 'cpu') return false;
    const device = this.db.getSettings().voiceDevice;
    if (device === 'cpu') return false;
    if (device === 'gpu') return true;
    // auto: keep the chat model's VRAM if a built-in model is loaded on a small GPU
    const chat = this.native.server.getState();
    if (chat.status === 'loaded' && chat.engineVariant !== 'cpu') {
      const gpu = await this.native.getGpu();
      if (!gpu.vramMiB || gpu.vramMiB < SMALL_GPU_MIB) return false;
    }
    return true;
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  /** Starts (or reuses) whisper-server with the chosen model; returns its base URL and model id. */
  private ensureServer(): Promise<{ baseUrl: string; model: string }> {
    return this.withLock(async () => {
      const engine = await this.activeEngine();
      if (!engine) throw new VoiceError('The speech engine is not installed. Open Settings → Voice and click Install.', 409);
      const models = await listWhisperModels();
      if (models.length === 0) throw new VoiceError('No speech model downloaded yet. Open Settings → Voice and download one.', 409);
      const wanted = this.db.getSettings().voiceModel;
      const model = models.find((m) => m.id === wanted) ?? models[0];
      const gpu = await this.useGpu(engine.variant);
      const state = this.server.getState();
      if (!this.server.isRunning(model.id, gpu, engine.variant) || !state.baseUrl) {
        try {
          const started = await this.server.start(engine, model, gpu);
          return { baseUrl: started.baseUrl!, model: model.id };
        } catch (err) {
          throw new VoiceError(err instanceof Error ? err.message : String(err), 502);
        }
      }
      return { baseUrl: state.baseUrl, model: model.id };
    });
  }

  async transcribe(
    wav: Uint8Array,
    overrides: { language?: string; translate?: boolean } = {}
  ): Promise<{ text: string; language: string; model: string; durationSec: number }> {
    if (wav.byteLength > MAX_VOICE_BYTES) throw new VoiceError('The recording is too long.', 413);
    const info = parseWavHeader(wav);
    if (!info) throw new VoiceError('The audio must be a PCM WAV file.', 400);
    if (info.dataBytes === 0) throw new VoiceError('The recording is empty.', 400);
    const settings = this.db.getSettings();
    const language = normalizeVoiceLanguage(overrides.language ?? settings.voiceLanguage);
    const translate = overrides.translate ?? settings.voiceTranslate;
    const external = this.externalUrl();
    const target = external ? { baseUrl: external, model: 'external' } : await this.ensureServer();
    try {
      const { text } = await transcribeWithServer(target.baseUrl, wav, { language, translate });
      return { text, language, model: target.model, durationSec: Math.round(info.durationSec * 10) / 10 };
    } catch (err) {
      throw new VoiceError(err instanceof Error ? err.message : String(err), 502);
    }
  }

  private startJob(label: string, run: (job: NativeJob, signal: AbortSignal) => Promise<string>): NativeJob {
    const job: NativeJob = {
      id: `vjob_${crypto.randomUUID().slice(0, 8)}`,
      kind: label.startsWith('whisper.cpp') ? 'engine' : 'download',
      label,
      status: 'running',
      message: 'Starting…',
      startedAt: Date.now(),
    };
    const controller = new AbortController();
    this.jobs.set(job.id, job);
    this.controllers.set(job.id, controller);
    void run(job, controller.signal)
      .then((msg) => {
        job.status = 'done';
        job.message = msg;
      })
      .catch((err: Error) => {
        job.status = controller.signal.aborted ? 'cancelled' : 'error';
        job.error = controller.signal.aborted ? undefined : err.message;
        job.message = controller.signal.aborted ? 'Cancelled.' : err.message;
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

  installEngine(variant: WhisperEngineVariant): NativeJob {
    if (!whisperSupportedVariants().includes(variant)) {
      throw new VoiceError(`The whisper.cpp ${variant} build is not available on ${process.platform}/${process.arch}.`, 400);
    }
    if ([...this.jobs.values()].some((j) => j.kind === 'engine' && j.status === 'running')) {
      throw new VoiceError('A speech engine install is already running.', 409);
    }
    return this.startJob(`whisper.cpp (${variant})`, async (job, signal) => {
      // A running server locks its files on Windows
      if (this.server.getState().variant === variant) await this.withLock(() => this.server.stop());
      const info = await installWhisperEngine(variant, {
        signal,
        onProgress: (p) => {
          job.message = p.message;
          job.received = p.received;
          job.total = p.total;
        },
      });
      return `whisper.cpp ${info.tag} (${variant}) installed.`;
    });
  }

  async removeEngine(variant: WhisperEngineVariant): Promise<void> {
    if (this.server.getState().variant === variant) await this.withLock(() => this.server.stop());
    await removeWhisperEngine(variant);
  }

  downloadModel(id: string): NativeJob {
    const entry = WHISPER_MODEL_CATALOG.find((m) => m.id === id);
    if (!entry) throw new VoiceError(`Unknown speech model "${id}".`, 400);
    return this.startJob(entry.label, async (job, signal) => {
      job.total = entry.size;
      job.message = `Downloading ${id}`;
      const dest = await downloadWhisperModel(id, {
        signal,
        onProgress: (p) => {
          job.received = p.received;
          if (p.total) job.total = p.total;
        },
      });
      return `Saved to ${dest}`;
    });
  }

  async removeModel(id: string): Promise<void> {
    if (this.server.getState().modelId === id) await this.withLock(() => this.server.stop());
    await removeWhisperModel(id);
  }

  async close(): Promise<void> {
    for (const c of this.controllers.values()) c.abort();
    await this.server.stop();
  }
}
