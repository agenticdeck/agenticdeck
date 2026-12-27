import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getLocalCodeHome } from '../config/paths.js';
import { downloadToFile, requireSha256, type DownloadProgress } from './download.js';
import type { GpuInfo } from './gpu.js';

const execFileAsync = promisify(execFile);

/** llama.cpp build flavours AgenticDeck can install. */
export type NativeEngineVariant = 'cuda' | 'vulkan' | 'cpu' | 'metal';

export interface InstalledEngine {
  variant: NativeEngineVariant;
  tag: string;
  serverPath: string;
  installedAt: number;
}

export interface EngineAssetPlan {
  tag: string;
  variant: NativeEngineVariant;
  assets: Array<{ name: string; url: string; size: number; digest?: string | null }>;
}

const RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15';

export function getEnginesDir(): string {
  return path.join(getLocalCodeHome(), 'engines', 'llama.cpp');
}

export function serverBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'llama-server.exe' : 'llama-server';
}

/** Variants that have prebuilt binaries on this platform, best first. */
export function supportedVariants(platform: NodeJS.Platform = process.platform, arch: string = process.arch): NativeEngineVariant[] {
  if (platform === 'darwin') return arch === 'arm64' ? ['metal'] : ['cpu'];
  if (arch === 'x64') return ['cuda', 'vulkan', 'cpu'];
  return ['vulkan', 'cpu'];
}

export function recommendedVariant(gpu: GpuInfo, platform: NodeJS.Platform = process.platform, arch: string = process.arch): NativeEngineVariant {
  const supported = supportedVariants(platform, arch);
  if (gpu.vendor === 'nvidia' && supported.includes('cuda')) return 'cuda';
  return supported[0] === 'cuda' ? 'vulkan' : supported[0];
}

/** `digest` is GitHub's own `sha256:<hex>` of the uploaded file. */
type ReleaseAsset = { name: string; browser_download_url: string; size: number; digest?: string | null };

function versionKey(v: string): number[] {
  return v.split('.').map((n) => Number(n) || 0);
}

function highest<T extends { ver: string }>(items: T[]): T | undefined {
  return [...items].sort((a, b) => {
    const ka = versionKey(a.ver);
    const kb = versionKey(b.ver);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
      const d = (kb[i] ?? 0) - (ka[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  })[0];
}

/** Picks the archives (and CUDA runtime, when needed) for a variant from a llama.cpp release's assets. */
export function pickEngineAssets(
  tag: string,
  assets: ReleaseAsset[],
  variant: NativeEngineVariant,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): EngineAssetPlan | null {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = (list: ReleaseAsset[]): EngineAssetPlan => ({
    tag,
    variant,
    assets: list.map((x) => ({ name: x.name, url: x.browser_download_url, size: x.size, digest: x.digest })),
  });
  const find = (re: RegExp) => assets.find((x) => re.test(x.name));

  if (platform === 'win32') {
    if (variant === 'cuda') {
      const builds = assets
        .map((x) => ({ x, m: new RegExp(`^llama-${esc}-bin-win-cuda-([\\d.]+)-${a}\\.zip$`).exec(x.name) }))
        .filter((e) => e.m)
        .map((e) => ({ asset: e.x, ver: e.m![1] }));
      const best = highest(builds);
      if (!best) return null;
      const runtime = find(new RegExp(`^cudart-llama-(?:${esc}-)?bin-win-cuda-${best.ver.replace(/\./g, '\\.')}-${a}\\.zip$`));
      return out(runtime ? [best.asset, runtime] : [best.asset]);
    }
    const name = variant === 'vulkan' ? 'vulkan' : 'cpu';
    const asset = find(new RegExp(`^llama-${esc}-bin-win-${name}-${a}\\.zip$`));
    return asset ? out([asset]) : null;
  }

  if (platform === 'linux') {
    if (variant === 'cuda') {
      const builds = assets
        .map((x) => ({ x, m: new RegExp(`^llama-${esc}-bin-ubuntu-cuda-([\\d.]+)-${a}\\.tar\\.gz$`).exec(x.name) }))
        .filter((e) => e.m)
        .map((e) => ({ asset: e.x, ver: e.m![1] }));
      const best = highest(builds);
      if (!best) return null;
      const runtime = find(new RegExp(`^cudart-llama-(?:${esc}-)?bin-ubuntu-cuda-${best.ver.replace(/\./g, '\\.')}-${a}\\.tar\\.gz$`));
      return out(runtime ? [best.asset, runtime] : [best.asset]);
    }
    const asset =
      variant === 'vulkan'
        ? find(new RegExp(`^llama-${esc}-bin-ubuntu-vulkan-${a}\\.tar\\.gz$`))
        : find(new RegExp(`^llama-${esc}-bin-ubuntu-${a}\\.tar\\.gz$`));
    return asset ? out([asset]) : null;
  }

  if (platform === 'darwin') {
    const asset = find(new RegExp(`^llama-${esc}-bin-macos-${a}\\.(tar\\.gz|zip)$`));
    return asset ? out([asset]) : null;
  }
  return null;
}

/** Newest llama.cpp build (tags `bNNNN`) that ships the requested variant for this machine. */
export async function resolveLatestEngine(variant: NativeEngineVariant, signal?: AbortSignal): Promise<EngineAssetPlan> {
  const res = await fetch(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AgenticDeck' },
    signal: signal ?? AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Could not query llama.cpp releases (HTTP ${res.status}).`);
  const releases = (await res.json()) as Array<{ tag_name: string; draft?: boolean; assets?: ReleaseAsset[] }>;
  for (const r of releases) {
    if (r.draft || !/^b\d+$/.test(r.tag_name)) continue;
    const plan = pickEngineAssets(r.tag_name, r.assets ?? [], variant);
    if (plan) return plan;
  }
  throw new Error(`No llama.cpp ${variant} build found for ${process.platform}/${process.arch}.`);
}

export async function findFile(dir: string, name: string, depth = 0): Promise<string | null> {
  if (depth > 4) return null;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) if (e.isFile() && e.name === name) return path.join(dir, e.name);
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = await findFile(path.join(dir, e.name), name, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export async function extractArchive(archive: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  if (process.platform === 'win32') {
    // Windows' bsdtar reads .zip; GNU tar from Git for Windows would treat "C:" as a host
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    try {
      await execFileAsync(sysTar, ['-xf', archive, '-C', dest], { timeout: 600_000, windowsHide: true });
      return;
    } catch {
      await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`,
        ],
        { timeout: 900_000, windowsHide: true }
      );
      return;
    }
  }
  if (archive.endsWith('.zip')) {
    await execFileAsync('unzip', ['-q', '-o', archive, '-d', dest], { timeout: 600_000 });
  } else {
    await execFileAsync('tar', ['-xzf', archive, '-C', dest], { timeout: 600_000 });
  }
}

/** Moves runtime libraries (e.g. cudart DLLs) next to llama-server if they were extracted elsewhere. */
export async function gatherLibraries(root: string, serverDir: string): Promise<void> {
  const libRe = process.platform === 'win32' ? /\.dll$/i : /\.so(\.\d+)*$|\.dylib$/i;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await visit(full, depth + 1);
      else if (dir !== serverDir && libRe.test(e.name)) {
        await fs.copyFile(full, path.join(serverDir, e.name)).catch(() => {});
      }
    }
  };
  await visit(root, 0);
}

export async function getInstalledEngine(variant: NativeEngineVariant): Promise<InstalledEngine | null> {
  try {
    const info = JSON.parse(
      await fs.readFile(path.join(getEnginesDir(), variant, 'engine.json'), 'utf8')
    ) as InstalledEngine;
    await fs.access(info.serverPath);
    return info;
  } catch {
    return null;
  }
}

export async function listInstalledEngines(): Promise<InstalledEngine[]> {
  const out: InstalledEngine[] = [];
  for (const v of ['cuda', 'vulkan', 'cpu', 'metal'] as NativeEngineVariant[]) {
    const e = await getInstalledEngine(v);
    if (e) out.push(e);
  }
  return out;
}

export interface EngineInstallProgress {
  phase: 'resolving' | 'downloading' | 'extracting' | 'done';
  message: string;
  received?: number;
  total?: number;
}

/**
 * Downloads the newest llama.cpp server build for `variant` into
 * `<AgenticDeck home>/engines/llama.cpp/<variant>` (replacing an older one).
 */
export async function installEngine(
  variant: NativeEngineVariant,
  options: { onProgress?: (p: EngineInstallProgress) => void; signal?: AbortSignal } = {}
): Promise<InstalledEngine> {
  const report = options.onProgress ?? (() => {});
  report({ phase: 'resolving', message: 'Finding the latest llama.cpp build…' });
  const plan = await resolveLatestEngine(variant, options.signal);

  const enginesDir = getEnginesDir();
  await fs.mkdir(enginesDir, { recursive: true });
  const staging = await fs.mkdtemp(path.join(enginesDir, `.${variant}-`));
  try {
    const total = plan.assets.reduce((n, a) => n + a.size, 0);
    let done = 0;
    const extractDir = path.join(staging, 'bin');
    for (const asset of plan.assets) {
      const archive = path.join(staging, asset.name);
      await downloadToFile(asset.url, archive, {
        sha256: requireSha256(asset.digest, asset.name),
        signal: options.signal,
        onProgress: (p: DownloadProgress) =>
          report({
            phase: 'downloading',
            message: `Downloading ${asset.name}`,
            received: done + p.received,
            total,
          }),
      });
      done += asset.size;
      report({ phase: 'extracting', message: `Extracting ${asset.name}…`, received: done, total });
      await extractArchive(archive, extractDir);
      await fs.rm(archive, { force: true });
    }

    const server = await findFile(extractDir, serverBinaryName());
    if (!server) throw new Error(`${serverBinaryName()} not found in the ${plan.tag} ${variant} build.`);
    await gatherLibraries(extractDir, path.dirname(server));
    if (process.platform !== 'win32') await fs.chmod(server, 0o755).catch(() => {});

    const target = path.join(enginesDir, variant);
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staging, target);
    const info: InstalledEngine = {
      variant,
      tag: plan.tag,
      serverPath: path.join(target, path.relative(staging, server)),
      installedAt: Date.now(),
    };
    await fs.writeFile(path.join(target, 'engine.json'), JSON.stringify(info, null, 2));
    report({ phase: 'done', message: `llama.cpp ${plan.tag} (${variant}) installed.` });
    return info;
  } catch (err) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function removeEngine(variant: NativeEngineVariant): Promise<void> {
  await fs.rm(path.join(getEnginesDir(), variant), { recursive: true, force: true });
}

export function platformLabel(): string {
  return `${os.platform()}/${os.arch()}`;
}
