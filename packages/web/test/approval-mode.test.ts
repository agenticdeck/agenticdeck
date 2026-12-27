import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODES,
  activeApprovalModeOption,
  getApprovalModeOptions,
} from '../src/utils/approval-mode';

describe('approval-mode options', () => {
  it('returns Ask, Auto-Edit, Auto-All with interactive-prompt descriptions for local and Claude Code', () => {
    for (const backend of ['lmstudio', 'claude-code'] as const) {
      const options = getApprovalModeOptions(backend);
      expect(options.map((o) => o.mode)).toEqual([...APPROVAL_MODES]);
      expect(options.map((o) => o.label)).toEqual(['Ask', 'Auto-Edit', 'Auto-All']);
      expect(options[0].description).toMatch(/ask/i);
      expect(options[1].description).toMatch(/edit files automatically/i);
      expect(options[1].description).toMatch(/ask/i);
      expect(options[2].description).toMatch(/without asking/i);
    }
  });

  it('describes read-only and auto-deny behaviour accurately for Antigravity', () => {
    const options = getApprovalModeOptions('antigravity');
    expect(options[0].description).toMatch(/read-only/i);
    expect(options[1].description).toMatch(/edit files automatically/i);
    expect(options[1].description).toMatch(/denied/i);
    expect(options[2].description).toMatch(/without asking/i);
  });

  it('describes sandbox levels accurately for Codex', () => {
    const options = getApprovalModeOptions('codex');
    expect(options[0].description).toMatch(/read-only sandbox/i);
    expect(options[1].description).toMatch(/workspace sandbox/i);
    expect(options[2].description).toMatch(/no sandbox/i);
  });

  it('keeps every description to a single non-empty line', () => {
    for (const backend of ['lmstudio', 'claude-code', 'antigravity', 'codex'] as const) {
      for (const opt of getApprovalModeOptions(backend)) {
        expect(opt.description.trim().length).toBeGreaterThan(10);
        expect(opt.description).not.toContain('\n');
      }
    }
  });

  it('finds the active option for a given backend and mode', () => {
    const opt = activeApprovalModeOption('codex', 'auto-edit');
    expect(opt.mode).toBe('auto-edit');
    expect(opt.label).toBe('Auto-Edit');
    expect(opt.description).toMatch(/sandbox/i);
  });
});
