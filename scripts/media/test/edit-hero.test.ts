import { describe, expect, it } from 'vitest';
import { duration, filterGraph, SHOTS } from '../edit-hero.mjs';

describe('hero video edit', () => {
  it('runs 30 to 60 seconds: local model, handover, job chain', () => {
    expect(duration(SHOTS)).toBeGreaterThanOrEqual(30);
    expect(duration(SHOTS)).toBeLessThanOrEqual(60);
    expect([...new Set(SHOTS.map((s) => s.clip))]).toEqual(['local-models', 'handover', 'job-chain-wide']);
  });

  it('never goes back in a clip, and every shot has a short caption', () => {
    SHOTS.forEach((shot, i) => {
      expect(shot.to).toBeGreaterThan(shot.from);
      const before = SHOTS[i - 1];
      if (before?.clip === shot.clip) expect(shot.from).toBeGreaterThanOrEqual(before.to);
      expect(shot.caption.length).toBeGreaterThan(0);
      expect(shot.caption.length).toBeLessThanOrEqual(60);
    });
  });

  it('joins all shots in order, each with its own caption file', () => {
    const graph = filterGraph(SHOTS.slice(0, 2), ['/tmp/a.txt', '/tmp/b.txt']);
    expect(graph).toMatch(/^\[0:v\].*a\.txt.*\[s0\];\[1:v\].*b\.txt.*\[s1\];\[s0\]\[s1\]concat=n=2:v=1/);
  });
});
