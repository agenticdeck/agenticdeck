import { describe, expect, it } from 'vitest';
import { detectLegacyDuplicateRules } from '../src/index.js';

describe('duplicate rules under numbered headings', () => {
  it('finds standard sections whatever the numbering style', () => {
    const md = ['## 1. Project conventions', '## 4) Saving quota and context', '## 5 Feature map', '## 6.1 Testing (quick)'].join('\n\n');
    expect(detectLegacyDuplicateRules(md).headings).toEqual([
      '1. Project conventions',
      '4) Saving quota and context',
      '5 Feature map',
      '6.1 Testing (quick)',
    ]);
  });

  it('leaves project-specific numbered sections alone', () => {
    const md = ['## 2. Branch policy', '## 3. LAN online play', '## 2026 Testing notes'].join('\n\n');
    expect(detectLegacyDuplicateRules(md).hasDuplicates).toBe(false);
  });
});
