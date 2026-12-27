import { describe, expect, it } from 'vitest';
import {
  buildWhisperArgs,
  cleanTranscript,
  isEnglishOnlyModel,
  isValidWhisperModelFile,
  normalizeVoiceLanguage,
  parseWavHeader,
  pickWhisperAsset,
  WHISPER_LANGUAGES,
  WHISPER_MODEL_CATALOG,
  whisperRecommendedVariant,
  whisperSupportedVariants,
} from '../src/native/whisper.js';

const asset = (name: string, size = 1) => ({ name, browser_download_url: `https://example.test/${name}`, size });

// Asset names as published by ggml-org/whisper.cpp (b5907 and the older b5130 naming)
const NEW = [
  'whisper-b5907-xcframework.zip',
  'whisper-bin-ubuntu-arm64.tar.gz',
  'whisper-bin-ubuntu-x64.tar.gz',
  'whisper-bin-win-cpu-arm64.zip',
  'whisper-bin-win-cuda-11.8.0-x64.zip',
  'whisper-bin-win-cuda-12.4.0-x64.zip',
  'whisper-bin-win-cuda-13.5-arm64.zip',
  'whisper-bin-Win32.zip',
  'whisper-bin-x64.zip',
  'whisper-blas-bin-x64.zip',
].map((n) => asset(n));
const OLD = ['whisper-bin-x64.zip', 'whisper-cublas-11.8.0-bin-x64.zip', 'whisper-cublas-12.4.0-bin-x64.zip'].map((n) => asset(n));

describe('whisper.cpp engine assets', () => {
  it('knows which platforms have prebuilt binaries', () => {
    expect(whisperSupportedVariants('win32', 'x64')).toEqual(['cuda', 'cpu']);
    expect(whisperSupportedVariants('win32', 'arm64')).toEqual(['cpu']);
    expect(whisperSupportedVariants('linux', 'x64')).toEqual(['cpu']);
    expect(whisperSupportedVariants('darwin', 'arm64')).toEqual([]);
    expect(whisperRecommendedVariant(true, 'win32', 'x64')).toBe('cuda');
    expect(whisperRecommendedVariant(true, 'linux', 'x64')).toBe('cpu');
    expect(whisperRecommendedVariant(false, 'darwin', 'arm64')).toBeNull();
  });

  it('picks the right archive per platform and variant', () => {
    expect(pickWhisperAsset('b5907', NEW, 'cpu', 'win32', 'x64')?.asset.name).toBe('whisper-bin-x64.zip');
    expect(pickWhisperAsset('b5907', NEW, 'cuda', 'win32', 'x64')?.asset.name).toBe('whisper-bin-win-cuda-12.4.0-x64.zip');
    expect(pickWhisperAsset('b5130', OLD, 'cuda', 'win32', 'x64')?.asset.name).toBe('whisper-cublas-12.4.0-bin-x64.zip');
    expect(pickWhisperAsset('b5907', NEW, 'cpu', 'win32', 'arm64')?.asset.name).toBe('whisper-bin-win-cpu-arm64.zip');
    expect(pickWhisperAsset('b5907', NEW, 'cpu', 'linux', 'x64')?.asset.name).toBe('whisper-bin-ubuntu-x64.tar.gz');
    expect(pickWhisperAsset('b5907', NEW, 'cpu', 'linux', 'arm64')?.asset.name).toBe('whisper-bin-ubuntu-arm64.tar.gz');
    expect(pickWhisperAsset('b5907', NEW, 'cuda', 'linux', 'x64')).toBeNull();
    expect(pickWhisperAsset('b5907', NEW, 'cpu', 'darwin', 'arm64')).toBeNull();
    // Tagged versions (vX.Y.Z) ship no assets
    expect(pickWhisperAsset('v1.9.6', [], 'cpu', 'win32', 'x64')).toBeNull();
  });

  it('starts the server on localhost, on CPU when asked', () => {
    const args = buildWhisperArgs('/m/ggml-small-q5_1.bin', 5555, { gpu: false, threads: 4 });
    expect(args).toEqual(['-m', '/m/ggml-small-q5_1.bin', '--host', '127.0.0.1', '--port', '5555', '-t', '4', '-l', 'auto', '-ng']);
    expect(buildWhisperArgs('/m/x.bin', 1, { gpu: true, threads: 2 })).not.toContain('-ng');
  });
});

describe('whisper models and languages', () => {
  it('never offers English-only models', () => {
    expect(WHISPER_MODEL_CATALOG.length).toBeGreaterThan(3);
    for (const m of WHISPER_MODEL_CATALOG) expect(isEnglishOnlyModel(m.id)).toBe(false);
    expect(isEnglishOnlyModel('ggml-base.en.bin')).toBe(true);
    expect(isEnglishOnlyModel('ggml-small.en-q5_1.bin')).toBe(true);
    expect(isValidWhisperModelFile('ggml-base.en.bin')).toBe(false);
    expect(isValidWhisperModelFile('../ggml-base.bin')).toBe(false);
    expect(isValidWhisperModelFile('ggml-large-v3-turbo-q5_0.bin')).toBe(true);
  });

  it('drops non-speech tags from transcripts', () => {
    expect(cleanTranscript(' [BLANK_AUDIO]\n')).toBe('');
    expect(cleanTranscript('[Music] Olá  mundo [Bell]')).toBe('Olá mundo');
  });

  it('normalizes the language setting', () => {
    expect(WHISPER_LANGUAGES.pt).toBe('Portuguese');
    expect(normalizeVoiceLanguage('pt')).toBe('pt');
    expect(normalizeVoiceLanguage(' EN ')).toBe('en');
    expect(normalizeVoiceLanguage('auto')).toBe('auto');
    expect(normalizeVoiceLanguage('klingon')).toBe('auto');
    expect(normalizeVoiceLanguage(42)).toBe('auto');
  });
});

describe('parseWavHeader', () => {
  const wav = (rate: number, channels: number, bits: number, samples: number, format = 1) => {
    const data = samples * channels * (bits / 8);
    const b = new Uint8Array(44 + data);
    const v = new DataView(b.buffer);
    const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
    s(0, 'RIFF');
    v.setUint32(4, 36 + data, true);
    s(8, 'WAVE');
    s(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, format, true);
    v.setUint16(22, channels, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * channels * (bits / 8), true);
    v.setUint16(32, channels * (bits / 8), true);
    v.setUint16(34, bits, true);
    s(36, 'data');
    v.setUint32(40, data, true);
    return b;
  };

  it('reads a 16 kHz mono PCM WAV', () => {
    expect(parseWavHeader(wav(16000, 1, 16, 16000))).toEqual({
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
      dataBytes: 32000,
      durationSec: 1,
    });
  });

  it('rejects non-WAV and non-PCM data', () => {
    expect(parseWavHeader(new TextEncoder().encode('this is not audio at all, just some text bytes'))).toBeNull();
    expect(parseWavHeader(wav(16000, 1, 32, 10, 3))).toBeNull(); // IEEE float
    expect(parseWavHeader(new Uint8Array(10))).toBeNull();
  });
});
