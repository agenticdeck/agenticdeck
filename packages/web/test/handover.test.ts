import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HANDOFF_PROMPT, HandoverModal, withHandoffPrompt } from '../src/components/Handover';

describe('withHandoffPrompt', () => {
  it('fills an empty or whitespace draft with HANDOFF_PROMPT', () => {
    expect(withHandoffPrompt('')).toBe(HANDOFF_PROMPT);
    expect(withHandoffPrompt('   \n\t ')).toBe(HANDOFF_PROMPT);
  });

  it('prepends HANDOFF_PROMPT above an existing draft without discarding it', () => {
    expect(withHandoffPrompt('Also check the CSS')).toBe(`${HANDOFF_PROMPT}\n\nAlso check the CSS`);
  });

  it('does not duplicate HANDOFF_PROMPT if it is already in the draft', () => {
    expect(withHandoffPrompt(HANDOFF_PROMPT)).toBe(HANDOFF_PROMPT);
    const combined = `${HANDOFF_PROMPT}\n\nExtra note`;
    expect(withHandoffPrompt(combined)).toBe(combined);
  });
});

describe('HandoverModal', () => {
  it('makes Just switch the primary default action and labels the secondary button Handover prompt', () => {
    const html = renderToStaticMarkup(
      React.createElement(HandoverModal, {
        from: 'claude-code',
        to: 'codex',
        onHandover: () => {},
        onJustSwitch: () => {},
        onClose: () => {},
      })
    );

    expect(html).toContain('class="btn btn-secondary"><svg');
    expect(html).toContain('Handover prompt</button>');
    expect(html).toContain('class="btn btn-primary" autofocus="">Just switch</button>');
    expect(html).not.toContain('>Hand over<');
  });
});
