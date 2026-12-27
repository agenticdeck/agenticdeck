import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMessage } from '../src/components/ChatMessage';
import type { StoredMessage } from '../src/types';
import { browserTestUrl, buildBrowserTestPrompt } from '../src/utils/browser-test';

describe('Test in browser', () => {
  it('prefers the typed preview URL, falls back to the detected one, and fixes wildcard hosts', () => {
    expect(browserTestUrl('http://localhost:5173/', 'http://localhost:5173/about')).toBe('http://localhost:5173/about');
    expect(browserTestUrl('http://localhost:5173/', '')).toBe('http://localhost:5173/');
    expect(browserTestUrl('http://0.0.0.0:3000', null)).toBe('http://localhost:3000/');
    expect(browserTestUrl('http://[::]:8080/app', null)).toBe('http://localhost:8080/app');
    expect(browserTestUrl(null, 'localhost:4000')).toBe('http://localhost:4000/');
    expect(browserTestUrl('http://localhost:1/', 'file:///etc/passwd')).toBe('http://localhost:1/');
    expect(browserTestUrl(null, null)).toBeNull();
  });

  it('builds the testing prompt with the URL and the dev command', () => {
    const text = buildBrowserTestPrompt({ url: 'http://localhost:5173/', command: 'pnpm dev', hasPlaywright: true });
    expect(text.startsWith('Test the running app in a browser: http://localhost:5173/ (dev server: `pnpm dev`).')).toBe(true);
    expect(text).toContain('Open http://localhost:5173/ and take a screenshot.');
    expect(text).toContain('browser_take_screenshot');
    expect(text).toContain('list of bugs');
    expect(text).not.toContain('Quick Setup Browser Testing');
  });

  it('tells the user how to set up browser tools when Playwright MCP is missing', () => {
    const text = buildBrowserTestPrompt({ url: 'http://localhost:3000/', hasPlaywright: false });
    expect(text).not.toContain('dev server:');
    expect(text).toContain('Quick Setup Browser Testing (Playwright)');
  });
});

describe('MCP image results in the chat', () => {
  it('renders a screenshot returned by a browser tool', () => {
    const message: StoredMessage = {
      id: 'm1',
      sessionId: 's1',
      turnId: 't1',
      role: 'tool',
      content: '(image)',
      toolCallId: 'c1',
      toolName: 'mcp__playwright__browser_take_screenshot',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      createdAt: 0,
    };
    const html = renderToStaticMarkup(
      React.createElement(ChatMessage, {
        message,
        toolCall: { id: 'c1', name: 'mcp__playwright__browser_take_screenshot', arguments: {} },
      })
    );
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).toContain('1 image');
  });
});
