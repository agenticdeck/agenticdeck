import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeFakeGguf } from './fake-gguf.js';
import {
  buildServerArgs,
  controlsOffloading,
  detectAmdLinux,
  engineFlags,
  memoryBudget,
  modelFit,
  parseServerFlags,
  parseWindowsAmd,
  readGgufMetadata,
  scanNativeModels,
  wantsMoeOffload,
} from '../src/index.js';

const GIB = 1024 ** 3;
const tmp = (name: string) => fs.mkdtemp(path.join(os.tmpdir(), `lc-moe-${name}-`));

describe('MoE models', () => {
  it('reads the expert count from the GGUF header', async () => {
    const dir = await tmp('gguf');
    await writeFakeGguf(path.join(dir, 'moe.gguf'), { 'general.architecture': 'qwen3moe', 'qwen3moe.expert_count': 128, 'qwen3moe.expert_used_count': 8 });
    await writeFakeGguf(path.join(dir, 'dense.gguf'), { 'general.architecture': 'llama' });
    expect((await readGgufMetadata(path.join(dir, 'moe.gguf'))).expertCount).toBe(128);
    const models = await scanNativeModels([dir]);
    expect(models.map((m) => [m.id, m.expertCount])).toEqual([['dense', undefined], ['moe', 128]]);
  });

  it('wants offloading by default on CUDA only, and never over manual choices', () => {
    const base = { setting: 'auto' as const, variant: 'cuda' as const, model: { expertCount: 64 }, gpuLayers: -1, extraArgs: [] as string[] };
    expect(wantsMoeOffload(base)).toBe(true);
    expect(wantsMoeOffload({ ...base, extraArgs: ['--top-k', '40', '--device', 'CUDA0'] })).toBe(true);
    expect(wantsMoeOffload({ ...base, variant: 'vulkan' })).toBe(false);
    expect(wantsMoeOffload({ ...base, variant: 'metal' })).toBe(false);
    expect(wantsMoeOffload({ ...base, variant: 'vulkan', setting: 'on' })).toBe(true);
    expect(wantsMoeOffload({ ...base, variant: 'cpu', setting: 'on' })).toBe(false);
    expect(wantsMoeOffload({ ...base, setting: 'off' })).toBe(false);
    expect(wantsMoeOffload({ ...base, model: { expertCount: 0 } })).toBe(false);
    expect(wantsMoeOffload({ ...base, model: {} })).toBe(false);
    expect(wantsMoeOffload({ ...base, gpuLayers: 0 })).toBe(false);
    for (const args of ['-ngl 20', '--n-cpu-moe 10', '-cmoe', '-ot exps=CPU', '--moe-cache-mib 4096', '--moe-cache-fit', '--fit off', '--device none']) {
      expect(controlsOffloading(args.split(' ')), args).toBe(true);
      expect(wantsMoeOffload({ ...base, extraArgs: args.split(' ') }), args).toBe(false);
    }
  });

  it('adds --moe-cache-fit only when asked, before the extra arguments', () => {
    const model = { id: 'm', name: 'M', path: '/m.gguf', sizeBytes: 1, root: '/' };
    const opts = { contextLength: 8192, gpuLayers: -1, flashAttention: 'auto' as const, useMmproj: true, extraArgs: ['--top-k', '40'] };
    expect(buildServerArgs(model, 1, opts)).not.toContain('--moe-cache-fit');
    expect(buildServerArgs(model, 1, { ...opts, moeCacheFit: true }).slice(-3)).toEqual(['--moe-cache-fit', '--top-k', '40']);
  });
});

describe('engine flag detection', () => {
  const HELP = [
    '----- common params -----',
    '',
    '-h,    --help, --usage                  print usage and exit',
    '-ncmoe, --n-cpu-moe N                   keep the experts of the first N layers in the',
    '                                        CPU, see --not-a-flag-here',
    '--moe-cache-fit                         pick the arguments: the experts kept in the CPU, --moe-cache-mib',
    '--spec-draft-cpu-moe, -cmoed, --cpu-moe-draft',
  ].join('\n');

  it('reads flag names from the help text, not from descriptions', () => {
    expect([...parseServerFlags(HELP)].sort()).toEqual(
      ['--cpu-moe-draft', '--help', '--moe-cache-fit', '--n-cpu-moe', '--spec-draft-cpu-moe', '--usage', '-cmoed', '-h', '-ncmoe'].sort()
    );
    expect(parseServerFlags(HELP.replace(/^--moe-cache-fit.*$/m, '')).has('--moe-cache-fit')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('asks an engine once per build and treats a failure as "no flags"', async () => {
    const dir = await tmp('engine');
    const serverPath = path.join(dir, 'llama-server');
    await fs.writeFile(serverPath, `#!/bin/sh\necho run >> "${dir}/runs"\ncat <<'END'\n${HELP}\nEND\n`, { mode: 0o755 });
    const engine = { variant: 'cuda' as const, tag: 'b1', serverPath, installedAt: 1 };
    const runs = async () => (await fs.readFile(path.join(dir, 'runs'), 'utf8')).trim().split('\n').length;
    expect((await engineFlags(engine)).has('--moe-cache-fit')).toBe(true);
    await engineFlags(engine);
    expect(await runs()).toBe(1);
    await engineFlags({ ...engine, tag: 'b2' });
    expect(await runs()).toBe(2);
    expect((await engineFlags({ ...engine, tag: 'b3', serverPath: path.join(dir, 'missing') })).size).toBe(0);
  });
});

describe('AMD GPU detection', () => {
  const card = async (root: string, name: string, files: Record<string, string>) => {
    await fs.mkdir(path.join(root, name, 'device'), { recursive: true });
    for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(root, name, 'device', file), `${text}\n`);
  };
  const apu = { vendor: '0x1002', mem_info_vram_total: String(GIB), mem_info_gtt_total: String(8 * GIB) };

  it('reads an APU and prefers a discrete card on Linux', async () => {
    const root = await tmp('drm');
    expect(await detectAmdLinux(root)).toBeNull();
    await card(root, 'card0', apu);
    await fs.mkdir(path.join(root, 'card0-DP-1'));
    expect(await detectAmdLinux(root)).toMatchObject({ vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 8192 });
    await card(root, 'card1', { vendor: '0x1002', mem_info_vram_total: String(16 * GIB), mem_info_gtt_total: String(16 * GIB), board_info: 'type : cem' });
    const discrete = await detectAmdLinux(root);
    expect(discrete).toMatchObject({ vendor: 'amd', integrated: false, vramMiB: 16384 });
    expect(discrete?.sharedMiB).toBeUndefined();
    expect(await detectAmdLinux(path.join(root, 'missing'))).toBeNull();
  });

  it('ignores other vendors on Linux', async () => {
    const root = await tmp('drm-intel');
    await card(root, 'card0', { vendor: '0x8086' });
    expect(await detectAmdLinux(root)).toBeNull();
  });

  it('parses the Windows query', () => {
    const rows = [{ name: 'AMD Radeon(TM) Graphics', bytes: 512 * 1024 ** 2 }, { name: 'AMD Radeon RX 7900 XTX', bytes: 24 * GIB }];
    expect(parseWindowsAmd(JSON.stringify(rows), 32768)).toEqual({ vendor: 'amd', name: 'AMD Radeon RX 7900 XTX', vramMiB: 24576, integrated: false });
    expect(parseWindowsAmd(JSON.stringify(rows[0]), 32768)).toMatchObject({ integrated: true, vramMiB: 512, sharedMiB: 16384 });
    for (const name of ['AMD Radeon 780M Graphics', 'AMD Radeon(TM) 8060S Graphics', 'AMD Radeon(TM) Vega 8 Graphics', 'AMD Custom GPU 0405']) {
      expect(parseWindowsAmd(JSON.stringify([{ name, bytes: null }]), 16384), name).toMatchObject({ integrated: true, vramMiB: undefined });
    }
    expect(parseWindowsAmd(JSON.stringify([{ name: 'AMD Radeon RX 7600M XT', bytes: 8 * GIB }]), 16384)?.integrated).toBe(false);
    expect(parseWindowsAmd('[]', 16384)).toBeNull();
    expect(parseWindowsAmd('', 16384)).toBeNull();
  });
});

describe('model list hints', () => {
  const discrete = { vendor: 'nvidia' as const, vramMiB: 12 * 1024 };

  it('tells GPU, MoE in RAM, dense on CPU and SSD streaming apart', () => {
    const budget = memoryBudget(discrete, 32 * GIB, 'cuda');
    expect(modelFit(8 * GIB, false, budget)).toBe('gpu');
    expect(modelFit(8 * GIB, true, budget)).toBe('gpu');
    expect(modelFit(24 * GIB, true, budget)).toBe('moe-ram');
    expect(modelFit(24 * GIB, false, budget)).toBe('dense-ram');
    expect(modelFit(60 * GIB, true, budget)).toBe('disk');
  });

  it('counts RAM shared with an integrated GPU once', () => {
    const budget = memoryBudget({ vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 8192 }, 15 * GIB, 'vulkan');
    expect(budget.gpuBytes).toBe(9 * GIB);
    expect(budget.totalBytes).toBe(14 * GIB); // 15 GiB RAM + 1 GiB reserved for the GPU - 2 GiB for the system
    expect(modelFit(7 * GIB, false, budget)).toBe('gpu');
    expect(modelFit(16 * GIB, true, budget)).toBe('disk');
  });

  it('ignores the GPU on a CPU engine and stays silent when its memory is unknown', () => {
    const cpu = memoryBudget(discrete, 32 * GIB, 'cpu');
    expect(modelFit(4 * GIB, false, cpu)).toBe('dense-ram');
    expect(modelFit(35 * GIB, false, cpu)).toBe('disk');
    const unknown = memoryBudget({ vendor: 'none' }, 32 * GIB, 'vulkan');
    expect(modelFit(4 * GIB, false, unknown)).toBeUndefined();
    expect(modelFit(64 * GIB, false, unknown)).toBe('disk');
  });
});
