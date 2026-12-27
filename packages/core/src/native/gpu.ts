import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GpuInfo {
  vendor: 'nvidia' | 'amd' | 'other' | 'none';
  name?: string;
  /** Dedicated memory; on an integrated GPU, the part of the RAM the firmware reserves for it */
  vramMiB?: number;
  /** The GPU shares the system RAM (APU, Apple Silicon) */
  integrated?: boolean;
  /** System RAM an integrated GPU may use on top of `vramMiB`. It is part of the RAM: never add the two. */
  sharedMiB?: number;
}

const MIB = 1024 * 1024;

/** Fast on its own: the AMD lookup on Windows starts PowerShell, which can take many seconds. */
export async function detectNvidia(): Promise<GpuInfo | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 8000, windowsHide: true }
    );
    const [name, mem] = stdout.trim().split('\n')[0].split(',').map((s) => s.trim());
    return name ? { vendor: 'nvidia', name, vramMiB: Number(mem) || undefined } : null;
  } catch {
    return null; // no NVIDIA driver
  }
}

/** The GPU a model would use: a discrete one before an integrated one, then the one with most memory. */
function bestGpu(gpus: GpuInfo[]): GpuInfo | null {
  return (
    [...gpus].sort(
      (a, b) => Number(a.integrated ?? false) - Number(b.integrated ?? false) || (b.vramMiB ?? 0) - (a.vramMiB ?? 0)
    )[0] ?? null
  );
}

/** AMD GPUs on Linux, from the files the amdgpu driver exposes (no ROCm or Vulkan tools needed). */
export async function detectAmdLinux(drmDir = '/sys/class/drm'): Promise<GpuInfo | null> {
  const cards = (await fs.readdir(drmDir).catch(() => [])).filter((n) => /^card\d+$/.test(n));
  const gpus: GpuInfo[] = [];
  for (const card of cards) {
    const read = (name: string) =>
      fs.readFile(path.join(drmDir, card, 'device', name), 'utf8').then((s) => s.trim(), () => undefined);
    const exists = (name: string) =>
      fs.access(path.join(drmDir, card, 'device', name)).then(() => true, () => false);
    if ((await read('vendor')) !== '0x1002') continue;
    const mib = async (name: string) => Math.round(Number(await read(name)) / MIB) || undefined;
    const vramMiB = await mib('mem_info_vram_total');
    // The driver hides `board_info` on APUs; kernels too old to have it still name a discrete card's memory vendor
    const integrated = !(await exists('board_info')) && !(await exists('mem_info_vram_vendor'));
    gpus.push(
      integrated
        ? { vendor: 'amd', name: 'AMD integrated GPU', vramMiB, integrated, sharedMiB: await mib('mem_info_gtt_total') }
        : { vendor: 'amd', name: 'AMD GPU', vramMiB, integrated }
    );
  }
  return bestGpu(gpus);
}

// Win32_VideoController lists the GPUs that are present but caps memory at 4 GB; the driver's registry key has the
// real size but also keeps removed cards. Joined by name they give both.
const WINDOWS_AMD_SCRIPT = [
  "$n = @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -like 'PCI\\VEN_1002*' } | ForEach-Object { $_.Name })",
  "$k = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*'",
  '$r = @(Get-ItemProperty -Path $k -ErrorAction SilentlyContinue | Where-Object { $n -contains $_.DriverDesc } | ' +
    "ForEach-Object { @{ name = $_.DriverDesc; bytes = $_.'HardwareInformation.qwMemorySize' } })",
  'ConvertTo-Json -Compress -InputObject $r',
].join('; ');

/** APU names: "Radeon(TM) Graphics", "Vega 8 Graphics", "R7 Graphics", "780M", "8060S", and the Steam Deck's "Custom GPU". */
function isIntegratedRadeon(name: string): boolean {
  return /^AMD Custom GPU|Radeon(\s*\(TM\))?\s+(Graphics|R\d\s+Graphics|(RX\s+)?Vega\s+\d+\s+(Mobile\s+)?Graphics|\d{3}M\b|8\d{3}S\b)/i.test(name);
}

/** Parses the JSON printed by the Windows query. */
export function parseWindowsAmd(json: string, ramMiB: number): GpuInfo | null {
  let rows: Array<{ name?: unknown; bytes?: unknown }>;
  try {
    const parsed = JSON.parse(json) as unknown;
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
  return bestGpu(
    rows
      .filter((r) => typeof r?.name === 'string' && r.name)
      .map((r) => {
        const name = String(r.name);
        const vramMiB = Math.round(Number(r.bytes) / MIB) || undefined;
        // Windows lets a GPU use up to half of the RAM as shared memory
        return isIntegratedRadeon(name)
          ? { vendor: 'amd', name, vramMiB, integrated: true, sharedMiB: Math.floor(ramMiB / 2) }
          : { vendor: 'amd', name, vramMiB, integrated: false };
      })
  );
}

async function detectAmdWindows(): Promise<GpuInfo | null> {
  try {
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_AMD_SCRIPT], {
      timeout: 15_000,
      windowsHide: true,
    });
    return parseWindowsAmd(stdout, Math.round(os.totalmem() / MIB));
  } catch {
    return null;
  }
}

/**
 * The GPU models run on. `llama-server --list-devices` is not used: it needs an installed engine, adds an
 * integrated GPU's reserved and shared memory together, and doesn't say that the GPU is integrated.
 */
export async function detectGpu(nvidiaLookup: Promise<GpuInfo | null> = detectNvidia()): Promise<GpuInfo> {
  const nvidia = await nvidiaLookup;
  if (nvidia) return nvidia;
  if (process.platform === 'linux') return (await detectAmdLinux()) ?? { vendor: 'none' };
  if (process.platform === 'win32') return (await detectAmdWindows()) ?? { vendor: 'none' };
  if (process.platform !== 'darwin') return { vendor: 'none' };
  // Metal uses up to about two thirds of the unified memory
  return process.arch === 'arm64'
    ? { vendor: 'other', integrated: true, sharedMiB: Math.floor((os.totalmem() / MIB) * (2 / 3)) }
    : { vendor: 'other' };
}
