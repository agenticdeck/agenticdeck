import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeFakeGguf } from './fake-gguf.js';
import {
  buildServerArgs,
  nativeContextFor,
  pickEngineAssets,
  readGgufMetadata,
  recommendedVariant,
  scanNativeModels,
  splitArgs,
} from '../src/index.js';

const asset = (name: string) => ({ name, browser_download_url: `https://x/${name}`, size: 100 });

describe('native engine (llama.cpp)', () => {
  const assets = [
    asset('cudart-llama-bin-win-cuda-12.4-x64.zip'),
    asset('cudart-llama-bin-win-cuda-13.5-x64.zip'),
    asset('llama-b13435-bin-win-cuda-12.4-x64.zip'),
    asset('llama-b13435-bin-win-cuda-13.5-x64.zip'),
    asset('llama-b13435-bin-win-vulkan-x64.zip'),
    asset('llama-b13435-bin-win-cpu-x64.zip'),
    asset('llama-b13435-bin-ubuntu-vulkan-x64.tar.gz'),
    asset('llama-b13435-bin-ubuntu-x64.tar.gz'),
    asset('llama-b13435-bin-ubuntu-cuda-13.5-x64.tar.gz'),
    asset('cudart-llama-b13435-bin-ubuntu-cuda-13.5-x64.tar.gz'),
    asset('llama-b13435-bin-macos-arm64.tar.gz'),
  ];

  it('picks the newest CUDA build plus its matching runtime on Windows', () => {
    const plan = pickEngineAssets('b13435', assets, 'cuda', 'win32', 'x64');
    expect(plan?.assets.map((a) => a.name)).toEqual([
      'llama-b13435-bin-win-cuda-13.5-x64.zip',
      'cudart-llama-bin-win-cuda-13.5-x64.zip',
    ]);
    expect(pickEngineAssets('b13435', assets, 'vulkan', 'win32', 'x64')?.assets[0].name).toBe('llama-b13435-bin-win-vulkan-x64.zip');
  });

  it('picks Linux (Steam Deck) and macOS builds', () => {
    expect(pickEngineAssets('b13435', assets, 'vulkan', 'linux', 'x64')?.assets[0].name).toBe('llama-b13435-bin-ubuntu-vulkan-x64.tar.gz');
    expect(pickEngineAssets('b13435', assets, 'cpu', 'linux', 'x64')?.assets[0].name).toBe('llama-b13435-bin-ubuntu-x64.tar.gz');
    expect(pickEngineAssets('b13435', assets, 'cuda', 'linux', 'x64')?.assets.map((a) => a.name)).toEqual([
      'llama-b13435-bin-ubuntu-cuda-13.5-x64.tar.gz',
      'cudart-llama-b13435-bin-ubuntu-cuda-13.5-x64.tar.gz',
    ]);
    expect(pickEngineAssets('b13435', assets, 'metal', 'darwin', 'arm64')?.assets[0].name).toBe('llama-b13435-bin-macos-arm64.tar.gz');
    expect(pickEngineAssets('b13435', [], 'cuda', 'win32', 'x64')).toBeNull();
  });

  it('recommends CUDA for NVIDIA and Vulkan otherwise', () => {
    expect(recommendedVariant({ vendor: 'nvidia', name: 'RTX' }, 'win32', 'x64')).toBe('cuda');
    expect(recommendedVariant({ vendor: 'none' }, 'linux', 'x64')).toBe('vulkan');
    expect(recommendedVariant({ vendor: 'other' }, 'darwin', 'arm64')).toBe('metal');
  });

  it('defaults to 70% of the model maximum and honors per-model choices', () => {
    const m = { id: 'vesper', maxContextLength: 262144 };
    expect(nativeContextFor(m, {}, 16384)).toBe(183296);
    expect(nativeContextFor(m, { vesper: 65536 }, 16384)).toBe(65536);
    expect(nativeContextFor(m, { vesper: 999999 }, 16384)).toBe(262144);
    expect(nativeContextFor({ id: 'x' }, {}, 16384)).toBe(16384);
    expect(nativeContextFor({ id: 'tiny', maxContextLength: 2048 }, {}, 16384)).toBe(2048);
  });

  it('builds llama-server arguments', () => {
    const model = { id: 'm', name: 'M', path: '/m.gguf', sizeBytes: 1, root: '/', mmprojPath: '/mmproj.gguf' };
    const args = buildServerArgs(model, 5555, {
      contextLength: 8192,
      gpuLayers: -1,
      flashAttention: 'auto',
      useMmproj: true,
      extraArgs: splitArgs('--n-cpu-moe 4 --override-kv "a=b c"'),
    });
    expect(args.join(' ')).toContain('-m /m.gguf --host 127.0.0.1 --port 5555 --alias m -c 8192 --jinja');
    expect(args).not.toContain('-ngl');
    expect(args).toContain('--mmproj');
    expect(args.slice(-4)).toEqual(['--n-cpu-moe', '4', '--override-kv', 'a=b c']);
    const noVision = buildServerArgs(model, 1, { contextLength: 1, gpuLayers: 20, flashAttention: 'on', useMmproj: false, extraArgs: [] });
    expect(noVision.join(' ')).toContain('-ngl 20');
    expect(noVision).not.toContain('--mmproj');
  });

  it('reads GGUF metadata and scans model folders (projectors attached, shards collapsed)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-native-'));
    const dir = path.join(root, 'org', 'Cool-7B-GGUF');
    await writeFakeGguf(path.join(dir, 'Cool-7B-Q4_K_M.gguf'), {
      'general.architecture': 'qwen3',
      'general.name': 'Cool 7B',
      'general.file_type': 15,
      'qwen3.context_length': 40960,
      'tokenizer.chat_template': '{% if enable_thinking %}<think>{% endif %}',
    });
    await writeFakeGguf(path.join(dir, 'mmproj-Cool-7B-F16.gguf'), { 'general.architecture': 'clip' });
    await writeFakeGguf(path.join(root, 'Big-00001-of-00002.gguf'), { 'general.architecture': 'llama' });
    await writeFakeGguf(path.join(root, 'Big-00002-of-00002.gguf'), { 'general.architecture': 'llama' });

    const meta = await readGgufMetadata(path.join(dir, 'Cool-7B-Q4_K_M.gguf'));
    expect(meta).toMatchObject({ architecture: 'qwen3', contextLength: 40960, fileType: 15, templateSupportsThinkingToggle: true });

    const models = await scanNativeModels([root]);
    expect(models.map((m) => m.id).sort()).toEqual(['big', 'cool-7b-q4_k_m']);
    const cool = models.find((m) => m.id === 'cool-7b-q4_k_m')!;
    expect(cool).toMatchObject({ quantization: 'Q4_K_M', maxContextLength: 40960, supportsThinkingToggle: true });
    expect(cool.mmprojPath).toContain('mmproj-Cool-7B-F16.gguf');
    const big = models.find((m) => m.id === 'big')!;
    const shardSize = (await fs.stat(path.join(root, 'Big-00001-of-00002.gguf'))).size;
    expect(big.sizeBytes).toBe(shardSize * 2);
  });
});
