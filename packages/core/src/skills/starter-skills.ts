import fs from 'node:fs/promises';
import path from 'node:path';
import { LOCALCODE_SKILLS_DIR, SKILL_FILE, parseSkillFile } from './skills.js';

/** Curated MIT-licensed starter skills from `obra/superpowers`. */
export const SUPERPOWERS_REPO = 'obra/superpowers';
export const SUPERPOWERS_REF = 'v7.1.0';
export const SUPERPOWERS_COMMIT = '522986dabe61efd8bee711a6ffe30df679cf6195';

const RAW_BASE = `https://raw.githubusercontent.com/${SUPERPOWERS_REPO}/${SUPERPOWERS_COMMIT}`;
const LICENSE_URL = `${RAW_BASE}/LICENSE`;
const LICENSE_FILE = 'LICENSE';
const MAX_SKILL_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

export interface StarterSkill {
  id: string;
  name: string;
  description: string;
  sourceRepo: typeof SUPERPOWERS_REPO;
  license: 'MIT';
  sourceUrl: string;
  skillPath: string;
}

export interface StarterSkillStatus extends StarterSkill {
  installed: boolean;
}

export interface InstallStarterSkillOptions {
  overwrite?: boolean;
  fetchFn?: typeof fetch;
}

export interface InstallStarterSkillResult {
  ok: boolean;
  skill?: StarterSkill;
  skillFile?: string;
  licenseFile?: string;
  error?: string;
}

const CATALOG_DEFS: ReadonlyArray<Pick<StarterSkill, 'id' | 'name' | 'description' | 'skillPath'>> = [
  {
    id: 'test-driven-development',
    name: 'Test-Driven Development',
    description: 'Write a failing test first, implement the minimal fix to pass, and refactor cleanly.',
    skillPath: 'skills/test-driven-development/SKILL.md',
  },
  {
    id: 'writing-plans',
    name: 'Writing Plans',
    description: 'Break specs and features into small, sequential, verifiable implementation tasks.',
    skillPath: 'skills/writing-plans/SKILL.md',
  },
  {
    id: 'requesting-code-review',
    name: 'Requesting Code Review',
    description: 'Run structured pre-review checks before merging changes or opening a pull request.',
    skillPath: 'skills/requesting-code-review/SKILL.md',
  },
  {
    id: 'systematic-debugging',
    name: 'Systematic Debugging',
    description: 'Follow a root-cause investigation cycle instead of guessing or patching symptoms.',
    skillPath: 'skills/systematic-debugging/SKILL.md',
  },
];

export const STARTER_SKILLS: readonly StarterSkill[] = CATALOG_DEFS.map((def) => ({
  ...def,
  sourceRepo: SUPERPOWERS_REPO,
  license: 'MIT',
  sourceUrl: `https://github.com/${SUPERPOWERS_REPO}/blob/${SUPERPOWERS_COMMIT}/${def.skillPath}`,
}));

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/** Returns the curated starter skill catalog annotated with whether each skill is installed in the workspace. */
export async function listStarterSkills(workspaceRoot: string): Promise<StarterSkillStatus[]> {
  return Promise.all(
    STARTER_SKILLS.map(async (skill) => ({
      ...skill,
      installed: await isFile(path.join(workspaceRoot, LOCALCODE_SKILLS_DIR, skill.id, SKILL_FILE)),
    }))
  );
}

async function fetchTextChecked(
  url: string,
  label: string,
  fetchFn: typeof fetch
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    return { ok: false, error: `Failed to download ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!res.ok) {
    return { ok: false, error: `Failed to download ${label}: HTTP ${res.status}` };
  }
  const text = await res.text();
  if (!text.trim()) {
    return { ok: false, error: `Downloaded ${label} is empty.` };
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_SKILL_BYTES) {
    return { ok: false, error: `Downloaded ${label} exceeds the ${MAX_SKILL_BYTES} byte limit.` };
  }
  return { ok: true, text };
}

/**
 * Installs a curated MIT-licensed starter skill from `obra/superpowers` (pinned commit)
 * into `<workspaceRoot>/.localcode/skills/<id>/SKILL.md` along with its `LICENSE` notice.
 */
export async function installStarterSkill(
  workspaceRoot: string,
  skillId: string,
  options: InstallStarterSkillOptions = {}
): Promise<InstallStarterSkillResult> {
  const skill = STARTER_SKILLS.find((entry) => entry.id === skillId);
  if (!skill) {
    return { ok: false, error: `Unknown starter skill "${skillId}".` };
  }

  const skillDir = path.join(workspaceRoot, LOCALCODE_SKILLS_DIR, skill.id);
  const skillAbs = path.join(skillDir, SKILL_FILE);
  const licenseAbs = path.join(skillDir, LICENSE_FILE);

  if (!options.overwrite && (await isFile(skillAbs))) {
    return {
      ok: false,
      skill,
      error: `Skill "${skill.id}" is already installed. Pass overwrite: true to replace it.`,
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const skillRes = await fetchTextChecked(`${RAW_BASE}/${skill.skillPath}`, skill.skillPath, fetchFn);
  if (!skillRes.ok) {
    return { ok: false, skill, error: skillRes.error };
  }

  const parsed = parseSkillFile(skillRes.text);
  if (!parsed.body.trim()) {
    return { ok: false, skill, error: `Downloaded skill "${skill.id}" has no valid body content.` };
  }

  const licenseRes = await fetchTextChecked(LICENSE_URL, LICENSE_FILE, fetchFn);
  if (!licenseRes.ok) {
    return { ok: false, skill, error: licenseRes.error };
  }

  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(skillAbs, skillRes.text, 'utf8');
  await fs.writeFile(licenseAbs, licenseRes.text, 'utf8');

  return {
    ok: true,
    skill,
    skillFile: `${LOCALCODE_SKILLS_DIR}/${skill.id}/${SKILL_FILE}`,
    licenseFile: `${LOCALCODE_SKILLS_DIR}/${skill.id}/${LICENSE_FILE}`,
  };
}
