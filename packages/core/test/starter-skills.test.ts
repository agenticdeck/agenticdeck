import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listSkills } from '../src/skills/skills.js';
import {
  STARTER_SKILLS,
  SUPERPOWERS_COMMIT,
  SUPERPOWERS_REPO,
  installStarterSkill,
  listStarterSkills,
} from '../src/skills/starter-skills.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-starter-skills-'));
  dirs.push(dir);
  return dir;
}

const VALID_SKILL = `---
name: test-driven-development
description: Write tests before implementation.
---
# Test-Driven Development

Follow red-green-refactor.
`;

const MIT_LICENSE = 'MIT License\n\nCopyright (c) Jesse Vincent\n';

describe('starter-skills', () => {
  it('exposes curated MIT skills from obra/superpowers pinned to a commit SHA', () => {
    expect(STARTER_SKILLS.length).toBeGreaterThanOrEqual(4);
    expect(SUPERPOWERS_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    for (const skill of STARTER_SKILLS) {
      expect(skill.sourceRepo).toBe(SUPERPOWERS_REPO);
      expect(skill.license).toBe('MIT');
      expect(skill.sourceUrl).toContain(SUPERPOWERS_COMMIT);
      expect(skill.skillPath).toMatch(/^skills\/.+\/SKILL\.md$/);
    }
  });

  it('lists skills with installed status', async () => {
    const ws = await makeWorkspace();
    const before = await listStarterSkills(ws);
    expect(before.every((s) => !s.installed)).toBe(true);

    const skillDir = path.join(ws, '.localcode', 'skills', 'writing-plans');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), VALID_SKILL, 'utf8');

    const after = await listStarterSkills(ws);
    expect(after.find((s) => s.id === 'writing-plans')?.installed).toBe(true);
    expect(after.find((s) => s.id === 'test-driven-development')?.installed).toBe(false);
  });

  it('installs a starter skill and MIT LICENSE using mocked fetchFn', async () => {
    const ws = await makeWorkspace();
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/LICENSE')) return new Response(MIT_LICENSE, { status: 200 });
      if (url.endsWith('/skills/test-driven-development/SKILL.md')) {
        return new Response(VALID_SKILL, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const res = await installStarterSkill(ws, 'test-driven-development', { fetchFn });
    expect(res.ok).toBe(true);
    expect(res.skillFile).toBe('.localcode/skills/test-driven-development/SKILL.md');
    expect(res.licenseFile).toBe('.localcode/skills/test-driven-development/LICENSE');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain(SUPERPOWERS_COMMIT);

    const installed = await listSkills(ws);
    expect(installed.some((s) => s.name === 'test-driven-development')).toBe(true);
    expect(await fs.readFile(path.join(ws, res.licenseFile!), 'utf8')).toBe(MIT_LICENSE);
  });

  it('refuses to overwrite an existing skill unless overwrite is true', async () => {
    const ws = await makeWorkspace();
    const skillPath = path.join(ws, '.localcode', 'skills', 'systematic-debugging', 'SKILL.md');
    await fs.mkdir(path.dirname(skillPath), { recursive: true });
    await fs.writeFile(skillPath, 'existing content', 'utf8');

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/LICENSE')) return new Response(MIT_LICENSE, { status: 200 });
      return new Response(VALID_SKILL, { status: 200 });
    });

    const blocked = await installStarterSkill(ws, 'systematic-debugging', { fetchFn });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('already installed');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await fs.readFile(skillPath, 'utf8')).toBe('existing content');

    const replaced = await installStarterSkill(ws, 'systematic-debugging', { overwrite: true, fetchFn });
    expect(replaced.ok).toBe(true);
    expect(await fs.readFile(skillPath, 'utf8')).toBe(VALID_SKILL);
  });

  it('rejects unknown ids, empty content, missing body, oversized files, and HTTP errors', async () => {
    const ws = await makeWorkspace();

    const unknown = await installStarterSkill(ws, '../escape', { fetchFn: vi.fn() });
    expect(unknown.ok).toBe(false);

    const empty = await installStarterSkill(ws, 'writing-plans', {
      fetchFn: vi.fn().mockResolvedValue(new Response('   \n  ', { status: 200 })),
    });
    expect(empty.ok).toBe(false);

    const noBody = await installStarterSkill(ws, 'writing-plans', {
      fetchFn: vi.fn().mockResolvedValue(new Response('---\nname: writing-plans\n---\n', { status: 200 })),
    });
    expect(noBody.ok).toBe(false);

    const huge = await installStarterSkill(ws, 'writing-plans', {
      fetchFn: vi.fn().mockResolvedValue(new Response('a'.repeat(64 * 1024 + 1), { status: 200 })),
    });
    expect(huge.ok).toBe(false);

    const httpErr = await installStarterSkill(ws, 'writing-plans', {
      fetchFn: vi.fn().mockResolvedValue(new Response('Boom', { status: 500 })),
    });
    expect(httpErr.ok).toBe(false);
  });
});
