import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { InstalledEngine } from './engine-installer.js';
import type { NativeModelFile } from './model-library.js';
import { KV_CACHE_K_SHORT, KV_CACHE_V_SHORT, wantsKvCacheQuant, type KvCacheQuant } from './kv-cache.js';
import { MOE_FIT_FLAG } from './moe-offload.js';
import {
  CACHE_REUSE_FLAG,
  controlsCacheReuse,
  controlsSlotSave,
  SLOT_SAVE_PATH_FLAG,
  SLOTS_FLAG,
} from './slot-cache.js';
import { SPEC_TYPE_FLAG, SPEC_TYPES, type SpeculationMode } from './speculation.js';
import { spawnInIsolatedScope } from './systemd-scope.js';

export interface NativeLoadOptions {
  contextLength: number;
  /** -1 = let llama.cpp fit layers to free VRAM automatically */
  gpuLayers: number;
  flashAttention: 'auto' | 'on' | 'off';
  /** KV-cache quantization ('auto' / 'q8_0' pass `-ctk q8_0 -ctv q8_0` when flash attention is not off and extraArgs do not override) */
  kvCacheQuant?: KvCacheQuant;
  /** Attach the vision projector when the model has one */
  useMmproj: boolean;
  /** Extra llama-server arguments (advanced) */
  extraArgs: string[];
  /** Let llama.cpp keep the experts in RAM and cache the most used ones in VRAM (engine must support it) */
  moeCacheFit?: boolean;
  /** Speculative decoding without a draft model (engine must support it) */
  speculation?: Exclude<SpeculationMode, 'off'>;
  /** Directory for llama-server KV-cache disk slots (`--slot-save-path`) */
  slotSavePath?: string;
  /** Enable `--slots` HTTP endpoint when `slotSavePath` is set */
  enableSlotsEndpoint?: boolean;
  /** Reuse KV-cache prefix chunks of at least this many tokens (`--cache-reuse`) */
  cacheReuse?: number;
}

export type NativeServerStatus = 'idle' | 'loading' | 'loaded' | 'error';

export interface NativeServerState {
  status: NativeServerStatus;
  modelId?: string;
  modelName?: string;
  engineVariant?: string;
  engineTag?: string;
  port?: number;
  baseUrl?: string;
  /** Context size the server actually allocated (from /props) */
  contextLength?: number;
  options?: NativeLoadOptions;
  error?: string;
  /** Set when the load had to fall back (e.g. smaller context) */
  note?: string;
  startedAt?: number;
  loadedAt?: number;
}

const MAX_LOG_LINES = 400;

// Never leave a llama-server holding VRAM after AgenticDeck exits (even on a crash)
const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;
export function trackChild(child: ChildProcess): void {
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const c of liveChildren) {
        try {
          c.kill();
        } catch {
          // already gone
        }
      }
    });
  }
}
const LOAD_TIMEOUT_MS = 15 * 60_000;

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Splits an "extra args" string like `--top-k 40 --override-kv "a=b"` into argv. */
export function splitArgs(input: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function buildServerArgs(model: NativeModelFile, port: number, opts: NativeLoadOptions): string[] {
  const args = [
    '-m', model.path,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--alias', model.id,
    '-c', String(opts.contextLength),
    '--jinja',
    '--parallel', '1',
    '-fa', opts.flashAttention,
  ];
  if (opts.gpuLayers >= 0) args.push('-ngl', String(opts.gpuLayers));
  if (
    opts.kvCacheQuant &&
    wantsKvCacheQuant({ setting: opts.kvCacheQuant, flashAttention: opts.flashAttention, extraArgs: opts.extraArgs })
  ) {
    args.push(KV_CACHE_K_SHORT, 'q8_0', KV_CACHE_V_SHORT, 'q8_0');
  }
  if (opts.useMmproj && model.mmprojPath) args.push('--mmproj', model.mmprojPath);
  if (opts.moeCacheFit) args.push(MOE_FIT_FLAG);
  if (opts.speculation) args.push(SPEC_TYPE_FLAG, SPEC_TYPES[opts.speculation]);
  if (opts.slotSavePath && !controlsSlotSave(opts.extraArgs)) {
    args.push(SLOT_SAVE_PATH_FLAG, opts.slotSavePath);
  }
  if (opts.slotSavePath && opts.enableSlotsEndpoint && !opts.extraArgs.includes(SLOTS_FLAG)) {
    args.push(SLOTS_FLAG);
  }
  if (opts.cacheReuse && opts.cacheReuse > 0 && !controlsCacheReuse(opts.extraArgs)) {
    args.push(CACHE_REUSE_FLAG, String(Math.floor(opts.cacheReuse)));
  }
  args.push(...opts.extraArgs);
  return args;
}

/** `llama-server` for an embedding model: on the CPU, so the chat model keeps the GPU. */
export function buildEmbeddingArgs(model: NativeModelFile, port: number, opts: NativeLoadOptions): string[] {
  const context = String(opts.contextLength);
  return [
    '-m', model.path,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--alias', model.id,
    '-c', context,
    '-b', context,
    '-ub', context,
    '-ngl', '0',
    '--embedding',
    ...opts.extraArgs,
  ];
}

/**
 * Runs one llama.cpp `llama-server` at a time — AgenticDeck's built-in replacement
 * for LM Studio. It serves the same OpenAI-compatible API on a private port.
 */
export class NativeModelServer {
  private child: ChildProcess | null = null;
  private state: NativeServerState = { status: 'idle' };
  private logs: string[] = [];
  private loadSeq = 0;

  constructor(private readonly buildArgs: typeof buildServerArgs = buildServerArgs) {}

  getState(): NativeServerState {
    return { ...this.state };
  }

  getLogs(): string[] {
    return [...this.logs];
  }

  private log(line: string): void {
    for (const l of line.split(/\r?\n/)) {
      if (!l.trim()) continue;
      this.logs.push(l);
    }
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
  }

  isLoaded(modelId: string, opts?: Partial<NativeLoadOptions>): boolean {
    if (this.state.status !== 'loaded' || this.state.modelId !== modelId) return false;
    if (opts?.contextLength && this.state.options && opts.contextLength !== this.state.options.contextLength) return false;
    return true;
  }

  async load(engine: InstalledEngine, model: NativeModelFile, opts: NativeLoadOptions): Promise<NativeServerState> {
    await this.unload();
    if (opts.slotSavePath) {
      await fs.mkdir(opts.slotSavePath, { recursive: true });
    }
    const seq = ++this.loadSeq;
    const port = await freePort();
    const args = this.buildArgs(model, port, opts);
    this.logs = [];
    this.log(`$ ${path.basename(engine.serverPath)} ${args.join(' ')}`);
    this.state = {
      status: 'loading',
      modelId: model.id,
      modelName: model.name,
      engineVariant: engine.variant,
      engineTag: engine.tag,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      options: opts,
      startedAt: Date.now(),
    };

    const child = await spawnInIsolatedScope(
      engine.serverPath,
      args,
      {
        cwd: path.dirname(engine.serverPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      'AgenticDeck llama-server'
    );
    this.child = child;
    trackChild(child);
    child.stdout?.on('data', (d) => this.log(String(d)));
    child.stderr?.on('data', (d) => this.log(String(d)));

    const exited = new Promise<string>((resolve) => {
      child.on('error', (err) => resolve(err.message));
      child.on('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        const reason = signal === 'SIGKILL' ? 'SIGKILL — possibly out of memory' : (signal ?? `code ${code}`);
        const msg = `llama-server exited (${reason})`;
        if (seq === this.loadSeq && this.state.status === 'loaded') {
          this.state = { ...this.state, status: 'error', error: `${msg}. ${this.lastError()}`.trim() };
        }
        resolve(msg);
      });
    });

    const ready = this.waitReady(port, seq);
    const result = await Promise.race([
      ready.then(
        () => null,
        (err: Error) => err.message
      ),
      exited.then((msg) => msg),
    ]);
    if (seq !== this.loadSeq) return this.getState(); // superseded by another load/unload

    if (result !== null) {
      if (child.exitCode === null) child.kill();
      this.child = null;
      this.state = { ...this.state, status: 'error', error: `${result}. ${this.lastError()}`.trim() };
      throw new Error(this.state.error);
    }

    const ctx = await this.readContextLength(port);
    this.state = { ...this.state, status: 'loaded', loadedAt: Date.now(), contextLength: ctx ?? opts.contextLength };
    return this.getState();
  }

  /** Most useful recent error line from the server log, for user-facing messages. */
  lastError(): string {
    const errs = this.logs.filter((l) => /error|failed|out of memory|unable|cannot|invalid/i.test(l)).slice(-3);
    return errs.join(' | ').slice(0, 600);
  }

  private async waitReady(port: number, seq: number): Promise<void> {
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (seq !== this.loadSeq) return;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('Timed out waiting for the model to load.');
  }

  private async readContextLength(port: number): Promise<number | undefined> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/props`, { signal: AbortSignal.timeout(5000) });
      const body = (await res.json()) as { default_generation_settings?: { n_ctx?: number }; n_ctx?: number };
      return body.default_generation_settings?.n_ctx ?? body.n_ctx;
    } catch {
      return undefined;
    }
  }

  async unload(): Promise<void> {
    this.loadSeq++;
    const child = this.child;
    this.child = null;
    this.state = { status: 'idle' };
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 8000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill();
    });
  }
}
