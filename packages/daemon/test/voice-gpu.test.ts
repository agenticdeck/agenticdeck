import { describe, expect, it } from 'vitest';
import { VoiceService } from '../src/runtime/voice-service.js';

type VoiceArgs = ConstructorParameters<typeof VoiceService>;

function voiceWith(nvidia: unknown): VoiceService {
  const native = {
    getNvidia: async () => nvidia,
    // The AMD lookup starts PowerShell on Windows and can take many seconds: voice must not wait for it
    getGpu: () => new Promise(() => {}),
  };
  return new VoiceService({} as VoiceArgs[0], native as unknown as VoiceArgs[1]);
}

describe('voice engine choice', () => {
  it('does not wait for the full GPU lookup', async () => {
    const hasNvidia = voiceWith({ vendor: 'nvidia', name: 'RTX', vramMiB: 8192 });
    const noNvidia = voiceWith(null);
    if (process.platform === 'win32' && process.arch === 'x64') {
      expect(await hasNvidia.recommendedVariant()).toBe('cuda');
    } else {
      await hasNvidia.recommendedVariant();
    }
    expect(await noNvidia.recommendedVariant()).not.toBe('cuda');
  }, 2000);
});
