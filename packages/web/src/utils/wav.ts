/**
 * Turns recorded audio into the 16 kHz mono 16-bit PCM WAV that whisper.cpp reads directly,
 * in the browser (Web Audio), so the daemon needs no ffmpeg.
 */

export const WHISPER_SAMPLE_RATE = 16_000;

/** Averages the channels into one. */
export function mixToMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return channels[0];
  const len = Math.min(...channels.map((c) => c.length));
  const out = new Float32Array(len);
  for (const ch of channels) for (let i = 0; i < len; i++) out[i] += ch[i] / channels.length;
  return out;
}

/**
 * Resamples to `toRate`. Downsampling averages each output sample's input window (a simple
 * low-pass that avoids most aliasing); upsampling interpolates linearly.
 */
export function resample(input: Float32Array, fromRate: number, toRate = WHISPER_SAMPLE_RATE): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      out[i] = sum / (end - start);
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const j = Math.floor(pos);
      const next = Math.min(j + 1, input.length - 1);
      out[i] = input[j] + (input[next] - input[j]) * (pos - j);
    }
  }
  return out;
}

/** 16-bit PCM WAV bytes (mono) for float samples in [-1, 1]. */
export function encodeWavPcm16(samples: Float32Array, sampleRate = WHISPER_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const str = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  str(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return new Uint8Array(buf);
}

/** Channels + sample rate → 16 kHz mono WAV bytes. */
export function toWhisperWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  return encodeWavPcm16(resample(mixToMono(channels), sampleRate, WHISPER_SAMPLE_RATE));
}

/** Decodes a MediaRecorder blob (webm/ogg/mp4) and converts it to a 16 kHz mono WAV blob. */
export async function recordingToWav(blob: Blob): Promise<Blob> {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  try {
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const wav = toWhisperWav(channels, audio.sampleRate);
    return new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
  } finally {
    void ctx.close().catch(() => {});
  }
}

/**
 * Inserts dictated text at the cursor, adding a space where it would otherwise run
 * into the neighbouring words. Returns the new text and caret position.
 */
export function insertDictation(text: string, caret: number, dictated: string): { text: string; caret: number } {
  const words = dictated.trim();
  if (!words) return { text, caret };
  const pos = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '';
  const inserted = `${lead}${words}${trail}`;
  return { text: before + inserted + after, caret: pos + lead.length + words.length };
}
