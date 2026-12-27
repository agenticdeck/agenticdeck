import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STARTING_PAGE_URL, windowPainted } from '../src/starting-page';

afterEach(() => vi.useRealTimers());

describe('starting page', () => {
  it('is a self-contained page with a status message', () => {
    const html = decodeURIComponent(STARTING_PAGE_URL.slice(STARTING_PAGE_URL.indexOf(',') + 1));
    expect(STARTING_PAGE_URL.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(html).toContain('Starting AgenticDeck');
    expect(html).not.toMatch(/https?:|<script/);
  });

  it.each(['ready-to-show', 'closed'])('stops waiting on %s', async (event) => {
    vi.useFakeTimers();
    const win = new EventEmitter();
    const painted = windowPainted(win);
    win.emit(event);
    await painted;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not hold up startup when the page never paints', async () => {
    vi.useFakeTimers();
    const painted = windowPainted(new EventEmitter(), 1500);
    vi.advanceTimersByTime(1500);
    await expect(painted).resolves.toBeUndefined();
  });
});
