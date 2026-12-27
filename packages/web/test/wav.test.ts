import { describe, expect, it } from 'vitest';
import { encodeWavPcm16, insertDictation, mixToMono, resample, toWhisperWav, WHISPER_SAMPLE_RATE } from '../src/utils/wav';

function header(bytes: Uint8Array) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(...bytes.slice(o, o + 4));
  return {
    riff: tag(0),
    wave: tag(8),
    fmt: tag(12),
    format: v.getUint16(20, true),
    channels: v.getUint16(22, true),
    rate: v.getUint32(24, true),
    byteRate: v.getUint32(28, true),
    bits: v.getUint16(34, true),
    data: tag(36),
    dataBytes: v.getUint32(40, true),
    riffSize: v.getUint32(4, true),
  };
}

describe('WAV conversion', () => {
  it('writes a 16-bit PCM mono header and clamps samples', () => {
    const wav = encodeWavPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5]), 16000);
    const h = header(wav);
    expect(h).toMatchObject({ riff: 'RIFF', wave: 'WAVE', fmt: 'fmt ', format: 1, channels: 1, rate: 16000, byteRate: 32000, bits: 16, data: 'data', dataBytes: 12 });
    expect(h.riffSize).toBe(wav.length - 8);
    const v = new DataView(wav.buffer);
    expect([0, 1, 2, 3, 4, 5].map((i) => v.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
  });

  it('mixes channels to mono', () => {
    expect(Array.from(mixToMono([new Float32Array([1, 0.5]), new Float32Array([0, 0.5])]))).toEqual([0.5, 0.5]);
    expect(mixToMono([])).toHaveLength(0);
  });

  it('resamples 48 kHz and 44.1 kHz to 16 kHz', () => {
    const second48 = new Float32Array(48000).fill(0.25);
    const out = resample(second48, 48000);
    expect(out).toHaveLength(16000);
    expect(out.every((x) => Math.abs(x - 0.25) < 1e-6)).toBe(true);
    expect(resample(new Float32Array(44100), 44100)).toHaveLength(16000);
    // A 1 kHz tone keeps its frequency: zero crossings stay ~2000 per second
    const tone = Float32Array.from({ length: 48000 }, (_, i) => Math.sin((2 * Math.PI * 1000 * i) / 48000));
    const down = resample(tone, 48000);
    let crossings = 0;
    for (let i = 1; i < down.length; i++) if (down[i - 1] < 0 !== down[i] < 0) crossings++;
    expect(crossings).toBeGreaterThan(1900);
    expect(crossings).toBeLessThan(2100);
  });

  it('upsamples by interpolation and leaves 16 kHz alone', () => {
    const same = new Float32Array([0.1, 0.2]);
    expect(resample(same, 16000)).toBe(same);
    expect(Array.from(resample(new Float32Array([0, 1]), 8000))).toEqual([0, 0.5, 1, 1]);
  });

  it('turns stereo 48 kHz into a 16 kHz mono WAV', () => {
    const l = new Float32Array(4800).fill(0.5);
    const r = new Float32Array(4800).fill(-0.5);
    const wav = toWhisperWav([l, r], 48000);
    const h = header(wav);
    expect(h.rate).toBe(WHISPER_SAMPLE_RATE);
    expect(h.channels).toBe(1);
    expect(h.dataBytes).toBe(1600 * 2);
  });
});

describe('insertDictation', () => {
  it('inserts at the cursor with spaces where needed', () => {
    expect(insertDictation('', 0, ' olá mundo ')).toEqual({ text: 'olá mundo', caret: 9 });
    expect(insertDictation('Fix the', 7, 'login bug')).toEqual({ text: 'Fix the login bug', caret: 17 });
    expect(insertDictation('Fix bug', 3, 'the login')).toEqual({ text: 'Fix the login bug', caret: 13 });
    expect(insertDictation('Hello .', 6, 'world')).toEqual({ text: 'Hello world.', caret: 11 });
    expect(insertDictation('keep', 4, '   ')).toEqual({ text: 'keep', caret: 4 });
  });
});
