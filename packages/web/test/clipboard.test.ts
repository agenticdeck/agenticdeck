import { describe, expect, it } from 'vitest';
import { isPointerMove } from '../src/utils/clipboard';

describe('sidebar group name: click copies, drag does not', () => {
  it('treats a still click as a click and a moved pointer as a drag', () => {
    expect(isPointerMove({ x: 10, y: 10 }, { clientX: 10, clientY: 10 })).toBe(false);
    expect(isPointerMove({ x: 10, y: 10 }, { clientX: 13, clientY: 7 })).toBe(false);
    expect(isPointerMove({ x: 10, y: 10 }, { clientX: 10, clientY: 30 })).toBe(true);
    expect(isPointerMove({ x: 10, y: 10 }, { clientX: 25, clientY: 10 })).toBe(true);
  });
});
