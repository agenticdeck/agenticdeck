import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PlanFirstBar, PlanFirstToggle } from '../src/components/PlanFirstControls';
import { canApprovePlan, planFirstGuarantee } from '../src/utils/plan-first';

const noop = () => {};

describe('canApprovePlan', () => {
  it('needs the switch on, a proposed plan and nothing running', () => {
    expect(canApprovePlan({ planFirst: true, planProposed: true }, false)).toBe(true);
    expect(canApprovePlan({ planFirst: true, planProposed: true }, true)).toBe(false);
    expect(canApprovePlan({ planFirst: true, planProposed: false }, false)).toBe(false);
    expect(canApprovePlan({ planFirst: false, planProposed: true }, false)).toBe(false);
    expect(canApprovePlan(null, false)).toBe(false);
  });
});

describe('planFirstGuarantee', () => {
  it('flags every CLI agent as weaker than the local loop', () => {
    expect(planFirstGuarantee('lmstudio').weaker).toBe(false);
    for (const backend of ['claude-code', 'codex', 'antigravity'] as const) {
      expect(planFirstGuarantee(backend).weaker).toBe(true);
    }
    expect(planFirstGuarantee('claude-code').text).toMatch(/hooks/);
    expect(planFirstGuarantee('codex').text).toMatch(/MCP/);
    expect(planFirstGuarantee('codex').text).toMatch(/deny rules for commands don't apply/);
    expect(planFirstGuarantee('antigravity').text).toMatch(/not enforced by AgenticDeck.*MCP/);
  });
});

describe('Plan first controls', () => {
  it('renders the switch state', () => {
    const off = renderToStaticMarkup(React.createElement(PlanFirstToggle, { on: false, onChange: noop }));
    const on = renderToStaticMarkup(React.createElement(PlanFirstToggle, { on: true, disabled: true, onChange: noop }));
    expect(off).toContain('aria-checked="false"');
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain('disabled=""');
  });

  it('states the guarantee and offers approval only when there is a plan', () => {
    const bar = (canApprove: boolean) =>
      renderToStaticMarkup(React.createElement(PlanFirstBar, { backend: 'antigravity', canApprove, onApprove: noop }));
    expect(bar(false)).toContain('no checkpoint (no Undo)');
    expect(bar(false)).toContain('plan-first-weaker');
    expect(bar(false)).not.toContain('Approve plan');
    expect(bar(true)).toContain('Approve plan');
  });
});
