import { describe, expect, it } from 'vitest';
import { contextFor, fitLabel, type NativeForm } from '../src/components/NativeModelsPanel';
import type { NativeModelFile } from '../src/types';

const model = { id: 'm', name: 'M', path: 'x', sizeBytes: 1, root: 'x', maxContextLength: 262144, defaultContextLength: 11264 } as NativeModelFile;
const form = { nativeContextLength: 16384, nativeModelContext: {} } as NativeForm;

describe('models panel', () => {
  it("shows the daemon's default context, and the user's choice over it", () => {
    expect(contextFor(model, form)).toBe(11264);
    expect(contextFor(model, { ...form, nativeModelContext: { m: 65536 } })).toBe(65536);
    expect(contextFor({ ...model, maxContextLength: undefined }, form)).toBe(16384);
  });

  it('replaces "fits in VRAM" when the memory is not free right now', () => {
    expect(fitLabel({ fit: 'gpu' })).toBe('fits in VRAM');
    expect(fitLabel({ fit: 'gpu', memoryShort: { neededBytes: 7e9, freeBytes: 4.2e9 } })).toBe(
      'not enough free memory now (needs about 7.0 GB, 4.2 GB usable)'
    );
  });
});
