import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLocalCodeHome } from '../config/paths.js';
import { downloadToFile, requireSha256 } from './download.js';
import { extractArchive, findFile, gatherLibraries, type EngineInstallProgress } from './engine-installer.js';
import { freePort, trackChild } from './native-server.js';
import { spawnInIsolatedScope } from './systemd-scope.js';

/**
 * Local speech-to-text with whisper.cpp's `whisper-server`, installed and run like the
 * built-in llama.cpp engine. Prebuilt binaries exist for Windows (x64: CPU and CUDA; arm64: CPU)
 * and Linux (x64 / arm64: CPU). ggml-org ships no macOS server binary, so voice input is
 * unavailable there.
 */
export type WhisperEngineVariant = 'cuda' | 'cpu';

export interface InstalledWhisperEngine {
  variant: WhisperEngineVariant;
  tag: string;
  serverPath: string;
  installedAt: number;
}

type ReleaseAsset = { name: string; browser_download_url: string; size: number; digest?: string | null };

export interface WhisperAssetPlan {
  tag: string;
  variant: WhisperEngineVariant;
  asset: { name: string; url: string; size: number; digest?: string | null };
}

const RELEASES_API = 'https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=15';
const HF_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

export function getWhisperEnginesDir(): string {
  return path.join(getLocalCodeHome(), 'engines', 'whisper.cpp');
}

export function getWhisperModelsDir(): string {
  return path.join(getLocalCodeHome(), 'models', 'whisper');
}

export function whisperServerBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
}

/** whisper.cpp builds with prebuilt binaries on this platform, best first (empty = unsupported). */
export function whisperSupportedVariants(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): WhisperEngineVariant[] {
  if (platform === 'win32') return arch === 'x64' ? ['cuda', 'cpu'] : arch === 'arm64' ? ['cpu'] : [];
  if (platform === 'linux') return arch === 'x64' || arch === 'arm64' ? ['cpu'] : [];
  return [];
}

export function whisperRecommendedVariant(
  hasNvidia: boolean,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): WhisperEngineVariant | null {
  const supported = whisperSupportedVariants(platform, arch);
  if (hasNvidia && supported.includes('cuda')) return 'cuda';
  return supported.includes('cpu') ? 'cpu' : null;
}

function highestVersion<T extends { ver: string }>(items: T[]): T | undefined {
  const key = (v: string) => v.split('.').map((n) => Number(n) || 0);
  return [...items].sort((a, b) => {
    const ka = key(a.ver);
    const kb = key(b.ver);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
      const d = (kb[i] ?? 0) - (ka[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  })[0];
}

/**
 * Picks the archive for a variant from a whisper.cpp release. Asset names have changed over
 * time (`whisper-cublas-12.4.0-bin-x64.zip` → `whisper-bin-win-cuda-12.4.0-x64.zip`), so both are matched.
 */
export function pickWhisperAsset(
  tag: string,
  assets: ReleaseAsset[],
  variant: WhisperEngineVariant,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): WhisperAssetPlan | null {
  if (!whisperSupportedVariants(platform, arch).includes(variant)) return null;
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  const plan = (x: ReleaseAsset): WhisperAssetPlan => ({
    tag,
    variant,
    asset: { name: x.name, url: x.browser_download_url, size: x.size, digest: x.digest },
  });
  const find = (re: RegExp) => assets.find((x) => re.test(x.name));

  if (platform === 'win32') {
    if (variant === 'cuda') {
      const builds = assets
        .map((x) => ({
          x,
          m: /^whisper-bin-win-cuda-([\d.]+)-x64\.zip$/.exec(x.name) ?? /^whisper-cublas-([\d.]+)-bin-x64\.zip$/.exec(x.name),
        }))
        .filter((e) => e.m)
        .map((e) => ({ x: e.x, ver: e.m![1] }));
      const best = highestVersion(builds);
      return best ? plan(best.x) : null;
    }
    const asset = a === 'arm64' ? find(/^whisper-bin-win-cpu-arm64\.zip$/) : find(/^whisper-bin-x64\.zip$/);
    return asset ? plan(asset) : null;
  }
  if (platform === 'linux') {
    const asset = find(new RegExp(`^whisper-bin-ubuntu-${a}\\.tar\\.gz$`));
    return asset ? plan(asset) : null;
  }
  return null;
}

/** Newest whisper.cpp build that ships the variant. The `vX.Y.Z` releases carry no binaries; `bNNNN` ones do. */
export async function resolveLatestWhisper(variant: WhisperEngineVariant, signal?: AbortSignal): Promise<WhisperAssetPlan> {
  const res = await fetch(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AgenticDeck' },
    signal: signal ?? AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Could not query whisper.cpp releases (HTTP ${res.status}).`);
  const releases = (await res.json()) as Array<{ tag_name: string; draft?: boolean; assets?: ReleaseAsset[] }>;
  for (const r of releases) {
    if (r.draft) continue;
    const p = pickWhisperAsset(r.tag_name, r.assets ?? [], variant);
    if (p) return p;
  }
  throw new Error(`No whisper.cpp ${variant} build found for ${process.platform}/${process.arch}.`);
}

export async function getInstalledWhisperEngine(variant: WhisperEngineVariant): Promise<InstalledWhisperEngine | null> {
  try {
    const info = JSON.parse(
      await fs.readFile(path.join(getWhisperEnginesDir(), variant, 'engine.json'), 'utf8')
    ) as InstalledWhisperEngine;
    await fs.access(info.serverPath);
    return info;
  } catch {
    return null;
  }
}

export async function listInstalledWhisperEngines(): Promise<InstalledWhisperEngine[]> {
  const out: InstalledWhisperEngine[] = [];
  for (const v of ['cuda', 'cpu'] as WhisperEngineVariant[]) {
    const e = await getInstalledWhisperEngine(v);
    if (e) out.push(e);
  }
  return out;
}

/** Downloads the newest `whisper-server` build into `<home>/engines/whisper.cpp/<variant>`. */
export async function installWhisperEngine(
  variant: WhisperEngineVariant,
  options: { onProgress?: (p: EngineInstallProgress) => void; signal?: AbortSignal } = {}
): Promise<InstalledWhisperEngine> {
  const report = options.onProgress ?? (() => {});
  report({ phase: 'resolving', message: 'Finding the latest whisper.cpp build…' });
  const plan = await resolveLatestWhisper(variant, options.signal);
  const dir = getWhisperEnginesDir();
  await fs.mkdir(dir, { recursive: true });
  const staging = await fs.mkdtemp(path.join(dir, `.${variant}-`));
  try {
    const archive = path.join(staging, plan.asset.name);
    await downloadToFile(plan.asset.url, archive, {
      sha256: requireSha256(plan.asset.digest, plan.asset.name),
      signal: options.signal,
      onProgress: (p) =>
        report({ phase: 'downloading', message: `Downloading ${plan.asset.name}`, received: p.received, total: plan.asset.size }),
    });
    report({ phase: 'extracting', message: `Extracting ${plan.asset.name}…` });
    const extractDir = path.join(staging, 'bin');
    await extractArchive(archive, extractDir);
    await fs.rm(archive, { force: true });
    const server = await findFile(extractDir, whisperServerBinaryName());
    if (!server) throw new Error(`${whisperServerBinaryName()} not found in the ${plan.tag} ${variant} build.`);
    await gatherLibraries(extractDir, path.dirname(server));
    if (process.platform !== 'win32') await fs.chmod(server, 0o755).catch(() => {});

    const target = path.join(dir, variant);
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staging, target);
    const info: InstalledWhisperEngine = {
      variant,
      tag: plan.tag,
      serverPath: path.join(target, path.relative(staging, server)),
      installedAt: Date.now(),
    };
    await fs.writeFile(path.join(target, 'engine.json'), JSON.stringify(info, null, 2));
    report({ phase: 'done', message: `whisper.cpp ${plan.tag} (${variant}) installed.` });
    return info;
  } catch (err) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function removeWhisperEngine(variant: WhisperEngineVariant): Promise<void> {
  await fs.rm(path.join(getWhisperEnginesDir(), variant), { recursive: true, force: true });
}

// ---- Models ----

export interface WhisperCatalogModel {
  /** File name in the Hugging Face repo and on disk */
  id: string;
  label: string;
  size: number;
  sha256: string;
  /** Rough speed on a typical CPU */
  speed: 'fastest' | 'fast' | 'medium' | 'slow';
  note: string;
}

/** Multilingual models only: the English-only `.en` models are never offered. */
export const WHISPER_MODEL_CATALOG: WhisperCatalogModel[] = [
  { id: 'ggml-tiny-q5_1.bin', label: 'Tiny (quantized)', size: 32_152_673, sha256: '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7', speed: 'fastest', note: 'Rough, for slow machines.' },
  { id: 'ggml-base-q5_1.bin', label: 'Base (quantized)', size: 59_707_625, sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898', speed: 'fastest', note: 'Quick dictation, some mistakes.' },
  { id: 'ggml-small-q5_1.bin', label: 'Small (quantized)', size: 190_085_487, sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb', speed: 'fast', note: 'Good balance on CPU. Recommended start.' },
  { id: 'ggml-medium-q5_0.bin', label: 'Medium (quantized)', size: 539_212_467, sha256: '19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f', speed: 'medium', note: 'More accurate, slower on CPU.' },
  { id: 'ggml-large-v3-turbo-q5_0.bin', label: 'Large v3 Turbo (quantized)', size: 574_041_195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2', speed: 'medium', note: 'Best accuracy for its size. Fast on a GPU.' },
  { id: 'ggml-large-v3-turbo-q8_0.bin', label: 'Large v3 Turbo (Q8)', size: 874_188_075, sha256: '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1', speed: 'slow', note: 'Near full quality. Best with a GPU.' },
  { id: 'ggml-large-v3-turbo.bin', label: 'Large v3 Turbo (full)', size: 1_624_555_275, sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69', speed: 'slow', note: 'Full precision. GPU recommended.' },
];

export function isEnglishOnlyModel(file: string): boolean {
  return /\.en([.-]|$)/i.test(file.replace(/\.bin$/i, ''));
}

/** Safe model file name: `ggml-*.bin`, no path parts, not English-only. */
export function isValidWhisperModelFile(file: string): boolean {
  return /^ggml-[\w.-]+\.bin$/.test(file) && !file.includes('..') && !isEnglishOnlyModel(file);
}

export interface WhisperModelFile {
  id: string;
  path: string;
  size: number;
}

export async function listWhisperModels(): Promise<WhisperModelFile[]> {
  const dir = getWhisperModelsDir();
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: WhisperModelFile[] = [];
  for (const e of entries) {
    if (!e.isFile() || !isValidWhisperModelFile(e.name)) continue;
    const full = path.join(dir, e.name);
    const st = await fs.stat(full).catch(() => null);
    if (st) out.push({ id: e.name, path: full, size: st.size });
  }
  // Catalog order (small → large), then anything the user added
  const order = (id: string) => {
    const i = WHISPER_MODEL_CATALOG.findIndex((m) => m.id === id);
    return i < 0 ? 999 : i;
  };
  return out.sort((a, b) => order(a.id) - order(b.id) || a.id.localeCompare(b.id));
}

export async function downloadWhisperModel(
  id: string,
  options: { onProgress?: (p: { received: number; total: number | null }) => void; signal?: AbortSignal } = {}
): Promise<string> {
  const model = WHISPER_MODEL_CATALOG.find((m) => m.id === id);
  if (!model) throw new Error(`Unknown speech model "${id}".`);
  const dest = path.join(getWhisperModelsDir(), id);
  await downloadToFile(`${HF_BASE}/${id}`, dest, { ...options, sha256: model.sha256 });
  return dest;
}

export async function removeWhisperModel(id: string): Promise<void> {
  if (!isValidWhisperModelFile(id)) throw new Error(`Invalid model file "${id}".`);
  await fs.rm(path.join(getWhisperModelsDir(), id), { force: true });
}

// ---- Languages ----

/** Languages whisper understands (code → English name). */
export const WHISPER_LANGUAGES: Record<string, string> = {
  en: 'English', pt: 'Portuguese', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian',
  nl: 'Dutch', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', ru: 'Russian', uk: 'Ukrainian',
  pl: 'Polish', tr: 'Turkish', ar: 'Arabic', hi: 'Hindi', ca: 'Catalan', sv: 'Swedish',
  id: 'Indonesian', fi: 'Finnish', vi: 'Vietnamese', he: 'Hebrew', el: 'Greek', ms: 'Malay',
  cs: 'Czech', ro: 'Romanian', da: 'Danish', hu: 'Hungarian', ta: 'Tamil', no: 'Norwegian',
  th: 'Thai', ur: 'Urdu', hr: 'Croatian', bg: 'Bulgarian', lt: 'Lithuanian', la: 'Latin',
  mi: 'Maori', ml: 'Malayalam', cy: 'Welsh', sk: 'Slovak', te: 'Telugu', fa: 'Persian',
  lv: 'Latvian', bn: 'Bengali', sr: 'Serbian', az: 'Azerbaijani', sl: 'Slovenian', kn: 'Kannada',
  et: 'Estonian', mk: 'Macedonian', br: 'Breton', eu: 'Basque', is: 'Icelandic', hy: 'Armenian',
  ne: 'Nepali', mn: 'Mongolian', bs: 'Bosnian', kk: 'Kazakh', sq: 'Albanian', sw: 'Swahili',
  gl: 'Galician', mr: 'Marathi', pa: 'Punjabi', si: 'Sinhala', km: 'Khmer', sn: 'Shona',
  yo: 'Yoruba', so: 'Somali', af: 'Afrikaans', oc: 'Occitan', ka: 'Georgian', be: 'Belarusian',
  tg: 'Tajik', sd: 'Sindhi', gu: 'Gujarati', am: 'Amharic', yi: 'Yiddish', lo: 'Lao',
  uz: 'Uzbek', fo: 'Faroese', ht: 'Haitian Creole', ps: 'Pashto', tk: 'Turkmen', nn: 'Nynorsk',
  mt: 'Maltese', sa: 'Sanskrit', lb: 'Luxembourgish', my: 'Myanmar', bo: 'Tibetan', tl: 'Tagalog',
  mg: 'Malagasy', as: 'Assamese', tt: 'Tatar', haw: 'Hawaiian', ln: 'Lingala', ha: 'Hausa',
  ba: 'Bashkir', jw: 'Javanese', su: 'Sundanese', yue: 'Cantonese',
};

/** `'auto'` or a whisper language code; anything else becomes `'auto'`. */
export function normalizeVoiceLanguage(value: unknown): string {
  if (typeof value !== 'string') return 'auto';
  const v = value.trim().toLowerCase();
  return v in WHISPER_LANGUAGES ? v : 'auto';
}

// ---- WAV ----

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  durationSec: number;
}

/** Reads a PCM WAV header (returns null when the bytes are not a usable PCM WAV). */
export function parseWavHeader(buf: Uint8Array): WavInfo | null {
  if (buf.length < 44) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  while (off + 8 <= buf.length) {
    const id = tag(off);
    const size = view.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || !fmt.channels || !fmt.sampleRate || !fmt.bits) return null;
      const dataBytes = Math.min(size, buf.length - body);
      const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
      return {
        sampleRate: fmt.sampleRate,
        channels: fmt.channels,
        bitsPerSample: fmt.bits,
        dataBytes,
        durationSec: dataBytes / bytesPerSec,
      };
    }
    off = body + size + (size % 2);
  }
  return null;
}

// ---- Server ----

export interface WhisperServerState {
  status: 'idle' | 'starting' | 'ready' | 'error';
  modelId?: string;
  variant?: WhisperEngineVariant;
  engineTag?: string;
  gpu?: boolean;
  baseUrl?: string;
  error?: string;
  readyAt?: number;
}

export interface TranscribeOptions {
  /** `'auto'` or a language code */
  language: string;
  translate: boolean;
  signal?: AbortSignal;
}

export interface TranscribeResult {
  text: string;
}

/** Sends a WAV to a running `whisper-server` (`POST /inference`) and returns the text. */
export async function transcribeWithServer(baseUrl: string, wav: Uint8Array, opts: TranscribeOptions): Promise<TranscribeResult> {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0.0');
  form.append('language', opts.language || 'auto');
  form.append('translate', opts.translate ? 'true' : 'false');
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/inference`, {
    method: 'POST',
    body: form,
    signal: opts.signal ?? AbortSignal.timeout(10 * 60_000),
  });
  const raw = await res.text();
  let body: { text?: string; error?: string } = {};
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    // not JSON
  }
  if (!res.ok || body.error) throw new Error(`Speech server error: ${body.error || raw.slice(0, 300) || `HTTP ${res.status}`}`);
  return { text: cleanTranscript(body.text ?? '') };
}

/** Drops whisper's non-speech tags (`[BLANK_AUDIO]`, `[Music]`, `[Bell]`) and squeezes whitespace. */
export function cleanTranscript(text: string): string {
  return text.replace(/\[[^\]\n]{1,40}\]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function buildWhisperArgs(modelPath: string, port: number, opts: { gpu: boolean; threads?: number }): string[] {
  const threads = opts.threads ?? Math.max(1, Math.min(8, os.cpus().length - 1));
  const args = ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-t', String(threads), '-l', 'auto'];
  if (!opts.gpu) args.push('-ng');
  return args;
}

const START_TIMEOUT_MS = 3 * 60_000;

/** Runs one `whisper-server` on a private port; it loads the model before it starts listening. */
export class WhisperServer {
  private child: ChildProcess | null = null;
  private state: WhisperServerState = { status: 'idle' };
  private logs: string[] = [];
  private seq = 0;

  getState(): WhisperServerState {
    return { ...this.state };
  }

  getLogs(): string[] {
    return [...this.logs];
  }

  isRunning(modelId: string, gpu: boolean, variant: WhisperEngineVariant): boolean {
    const s = this.state;
    return s.status === 'ready' && s.modelId === modelId && s.gpu === gpu && s.variant === variant;
  }

  private log(text: string): void {
    for (const l of text.split(/\r?\n/)) if (l.trim()) this.logs.push(l);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
  }

  async start(engine: InstalledWhisperEngine, model: WhisperModelFile, gpu: boolean): Promise<WhisperServerState> {
    await this.stop();
    const seq = ++this.seq;
    const port = await freePort();
    const args = buildWhisperArgs(model.path, port, { gpu });
    this.logs = [];
    this.log(`$ ${path.basename(engine.serverPath)} ${args.join(' ')}`);
    const baseUrl = `http://127.0.0.1:${port}`;
    this.state = { status: 'starting', modelId: model.id, variant: engine.variant, engineTag: engine.tag, gpu, baseUrl };
    const dir = path.dirname(engine.serverPath);
    const env = { ...process.env };
    if (process.platform === 'linux') env.LD_LIBRARY_PATH = [dir, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
    const child = await spawnInIsolatedScope(
      engine.serverPath,
      args,
      { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      'AgenticDeck whisper-server'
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
        const msg = `whisper-server exited (${reason})`;
        if (seq === this.seq && this.state.status === 'ready') this.state = { ...this.state, status: 'error', error: msg };
        resolve(msg);
      });
    });
    const ready = (async () => {
      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline && seq === this.seq) {
        try {
          await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(2000) });
          return null;
        } catch {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      return 'Timed out waiting for the speech model to load.';
    })();
    const failure = await Promise.race([ready, exited]);
    if (seq !== this.seq) return this.getState();
    if (failure) {
      if (child.exitCode === null) child.kill();
      this.child = null;
      const errs = this.logs.filter((l) => /error|failed|unable|cannot|invalid/i.test(l)).slice(-3).join(' | ');
      this.state = { ...this.state, status: 'error', error: `${failure}. ${errs}`.trim() };
      throw new Error(this.state.error);
    }
    this.state = { ...this.state, status: 'ready', readyAt: Date.now() };
    return this.getState();
  }

  async stop(): Promise<void> {
    this.seq++;
    const child = this.child;
    this.child = null;
    this.state = { status: 'idle' };
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill();
    });
  }
}
