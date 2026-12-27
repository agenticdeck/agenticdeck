import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_CODE_MODELS,
  MODEL_SOURCES,
  applyAntigravityModelTiers,
  describeClaudeModels,
  fetchAntigravityModelTiers,
  fetchClaudeModels,
  forgetProviderModels,
  listProviderModels,
  parseAntigravityModelTiers,
  parseAntigravityModels,
  parseClaudeModelIds,
  resetModelsMemoryCache,
  resolveClaudeModel,
  type ModelSource,
} from '../src/providers/cli-models.js';

const PAGE = `
| Claude Opus 7.1 | \`claude-opus-7-1\` | ... |
| Claude Sonnet 7.1 | \`claude-sonnet-7-1\` | \`claude-sonnet-7-1-20270101\` |
Use claude-haiku-5-5 or claude-opus-7-1 again; ignore claude-opus-4-1-beta and anthropic.claude-x.
`;

function fakeFetch(body: string, ok = true) {
  return vi.fn(async () => ({ ok, status: ok ? 200 : 500, text: async () => body })) as unknown as typeof fetch;
}

const claude = (fetchImpl: typeof fetch): ModelSource => ({
  ...MODEL_SOURCES['claude-code'],
  fetch: () => fetchClaudeModels(fetchImpl),
});

const antigravity = (fetch: ModelSource['fetch']): ModelSource => ({ ...MODEL_SOURCES.antigravity, fetch });

const ids = (result: { models: Array<{ id: string }> }) => result.models.map((m) => m.id);

describe('cloud model lists', () => {
  let home: string;
  const prevHome = process.env.LOCAL_CODE_HOME;

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'lc-models-'));
    process.env.LOCAL_CODE_HOME = home;
    resetModelsMemoryCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
    else process.env.LOCAL_CODE_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('parses undated pinned IDs, deduplicated and newest first', () => {
    expect(parseClaudeModelIds(PAGE)).toEqual([
      { id: 'claude-opus-7-1', label: 'Claude Opus 7.1' },
      { id: 'claude-sonnet-7-1', label: 'Claude Sonnet 7.1' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    ]);
  });

  it('merges Claude results with the built-in list, aliases first', async () => {
    const merged = ids(await listProviderModels('claude-code', false, claude(fakeFetch(PAGE))));
    expect(merged.slice(0, 4)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(merged.indexOf('claude-opus-7-1')).toBeLessThan(merged.indexOf('claude-opus-5-6'));
    for (const m of CLAUDE_CODE_MODELS) expect(merged).toContain(m.id);
  });

  it('resolves a family alias to the newest listed model', async () => {
    const env = { CLAUDE_CONFIG_DIR: home };
    expect(resolveClaudeModel('opus', { env })).toBe('claude-opus-5-6'); // built-in list, nothing checked yet

    await listProviderModels('claude-code', false, claude(fakeFetch(PAGE)));
    resetModelsMemoryCache(); // as after a restart: read from the disk cache
    expect(resolveClaudeModel('opus', { env })).toBe('claude-opus-7-1');
    expect(resolveClaudeModel(' haiku ', { env })).toBe('claude-haiku-5-5');

    // Pinned IDs, custom names and the CLI default are left alone
    expect(resolveClaudeModel('claude-opus-5-5', { env })).toBe('claude-opus-5-5');
    expect(resolveClaudeModel('opus[1m]', { env })).toBe('opus[1m]');
    expect(resolveClaudeModel(null, { env })).toBeNull();
  });

  it('lets the CLI resolve an alias that the user setup redirects', () => {
    const env = { CLAUDE_CONFIG_DIR: home };
    for (const redirect of [{ CLAUDE_CODE_USE_BEDROCK: '1' }, { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5' }]) {
      expect(resolveClaudeModel('opus', { env: { ...env, ...redirect } })).toBe('opus');
    }

    const project = path.join(home, 'project');
    mkdirSync(path.join(project, '.claude'), { recursive: true });
    writeFileSync(
      path.join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://localhost:4000' } })
    );
    expect(resolveClaudeModel('opus', { env, cwd: project })).toBe('opus');
    expect(resolveClaudeModel('opus', { env, cwd: home })).toBe('claude-opus-5-6');
  });

  it('names the version each alias stands for', () => {
    const label = (env: NodeJS.ProcessEnv) => describeClaudeModels(CLAUDE_CODE_MODELS, env).find((m) => m.id === 'opus')!.label;
    expect(label({})).toBe('Opus (latest: 5.6)');
    expect(label({ ANTHROPIC_BASE_URL: 'http://localhost:4000' })).toBe('Opus (latest)');
  });

  it('reads IDs without a minor version as newer than the previous major', () => {
    const models = parseClaudeModelIds('claude-opus-5-6 claude-opus-6 claude-opus-4-20250514');
    expect(models).toEqual([
      { id: 'claude-opus-6', label: 'Claude Opus 6' },
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
    ]);
  });

  it('checks once a day, caches on disk, and checks again when forced', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fetch = vi.fn(async () => [{ id: 'gemini-9', label: 'Gemini 9' }]);
    const source = antigravity(fetch);
    expect(ids(await listProviderModels('antigravity', false, source))).toEqual(['gemini-9']);
    expect(existsSync(path.join(home, 'cache', 'models-antigravity.json'))).toBe(true);

    resetModelsMemoryCache();
    await listProviderModels('antigravity', false, source); // served from the disk cache
    expect(fetch).toHaveBeenCalledTimes(1);

    await listProviderModels('antigravity', true, source);
    expect(fetch).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    await listProviderModels('antigravity', false, source);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('shares one check between simultaneous requests', async () => {
    const fetch = vi.fn(async () => [{ id: 'gemini-9', label: 'Gemini 9' }]);
    const source = antigravity(fetch);
    await Promise.all([
      listProviderModels('antigravity', false, source),
      listProviderModels('antigravity', false, source),
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good list when a check fails', async () => {
    await listProviderModels('claude-code', false, claude(fakeFetch(PAGE)));
    const result = await listProviderModels('claude-code', true, claude(fakeFetch('', false)));
    expect(ids(result)).toContain('claude-opus-7-1');
    expect(result.error).toBe('HTTP 500');
  });

  it('falls back to the built-in list when offline, and reports an empty list', async () => {
    const offline = async (): Promise<never> => {
      throw new Error('offline');
    };
    const claudeResult = await listProviderModels('claude-code', false, claude(offline as typeof fetch));
    expect(ids(claudeResult)).toContain('claude-sonnet-5-6');
    expect(claudeResult.error).toBeUndefined();
    expect(await listProviderModels('antigravity', false, antigravity(offline))).toEqual({
      models: [],
      error: 'offline',
    });
  });

  it('forgets a list after the account changes', async () => {
    await listProviderModels('antigravity', false, antigravity(async () => [{ id: 'old', label: 'Old' }]));
    forgetProviderModels('antigravity');
    const next = antigravity(async () => [{ id: 'new', label: 'New' }]);
    expect(ids(await listProviderModels('antigravity', false, next))).toEqual(['new']);
  });

  it('parses Antigravity model tiers and defaults from the live docs page', async () => {
    const AGY_DOCS = `
| Model | Free & Google AI Plus | Google AI Pro | Google AI Ultra | Enterprise |
| --- | --- | --- | --- | --- |
| ![](/icon.png)[Gemini Neon](/blog/neon) | ❌ | ✅† | ✅ | ✅ |
| ![](/icon.png)[Gemini Carbon](/blog/carbon) | ❌ | ✅† | ✅ | ✅ |
| ![](/icon.png)[Gemini Helium](/blog/helium) | ✅ | ✅ | ✅ | ✅ |
| ![](/icon.png)[Gemini Hydrogen](/blog/hydrogen) | ✅ | ✅ | ✅ | ✅ |
| ![](/icon.png)[Gemini Titanium](/blog/titanium) | ❌ | ✅ | ✅ | ✅ |
| ![](/icon.png)[Gemini 3.8 Flash](/blog/flash) | ❌ | ❌ | ❌ | ✅ |

| Role | Responsibilities | Supported models |
| --- | --- | --- |
| **Orchestrator Model** (planner) | Plans | [**Gemini Neon**](#neon) (default), [**Gemini Carbon**](/blog/carbon), **Claude Opus 5.5** |
| **Executor Model** | Implements | [**Gemini Helium**](#helium) (default), [**Gemini Hydrogen**](/blog/hydrogen) _(fallback when Gemini Helium isn't available)_, [**Gemini Neon**](#neon), **Claude Sonnet 5.5** |
`;
    const tiers = parseAntigravityModelTiers(AGY_DOCS);
    expect(tiers.get('gemini neon')).toEqual({ tier: 'high', preferred: true });
    expect(tiers.get('gemini carbon')).toEqual({ tier: 'high' });
    expect(tiers.get('gemini helium')).toEqual({ tier: 'medium', preferred: true });
    expect(tiers.get('gemini hydrogen')).toEqual({ tier: 'low' });
    expect(tiers.get('gemini titanium')).toEqual({ tier: 'high' });
    expect(tiers.get('gemini 3.8 flash')).toEqual({ tier: 'medium' });

    const parsed = parseAntigravityModels(
      [
        'gemini-4-neon-high\tGemini Neon (High)',
        'gemini-4-carbon-medium\tGemini Carbon (Medium)',
        'gemini-helium-medium\tGemini Helium (Medium)',
        'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
        'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      ].join('\n')
    );
    const enriched = applyAntigravityModelTiers(parsed, tiers);
    expect(enriched).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', tier: 'high', preferred: true },
      { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)', tier: 'high' },
      { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', tier: 'medium', preferred: true },
      { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)', tier: 'low' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    ]);

    // Network failures return an empty map without throwing
    expect((await fetchAntigravityModelTiers(fakeFetch('', false))).size).toBe(0);
    expect((await fetchAntigravityModelTiers(fakeFetch(AGY_DOCS))).get('gemini carbon')).toEqual({ tier: 'high' });
  });
});
