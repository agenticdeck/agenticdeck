import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import { findCodexBinary } from './codex-files.js';
import type { CliModelOption, ModelTier, SessionBackend } from '../types/index.js';

const execFileAsync = promisify(execFile);

/**
 * Claude Code has no "list models" command. The aliases stand for the latest
 * model of each family (see `resolveClaudeModel`); pinned full IDs come from
 * Anthropic's public models page (see `MODEL_SOURCES`), with this list as the
 * offline fallback. The picker also accepts any custom model name.
 */
export const CLAUDE_CODE_MODELS: CliModelOption[] = [
  { id: 'fable', label: 'Fable (latest)' },
  { id: 'opus', label: 'Opus (latest)' },
  { id: 'sonnet', label: 'Sonnet (latest)' },
  { id: 'haiku', label: 'Haiku (latest)' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];

/** Public Antigravity models doc used to verify model tiers and defaults online. */
export const ANTIGRAVITY_MODELS_URL = 'https://antigravity.google/docs/models.md';

export interface ModelTierInfo {
  tier: ModelTier;
  preferred?: boolean;
}

const AGY_LABEL_EFFORT_RE = /\s*\((?:extra[\s-]+high|x-?high|high|medium|med|low|none|max|thinking)\)\s*$/i;
const AGY_ID_EFFORT_RE = /[-_](?:x-?high|high|medium|med|low|none|max)$/i;

function normalizeModelLookupKey(raw: string): string {
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`†‡]/g, '')
    .replace(AGY_LABEL_EFFORT_RE, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function modelLookupKeys(name: string): string[] {
  const base = normalizeModelLookupKey(name);
  if (!base) return [];
  const keys = [base];
  // Also match without a numeric generation token (e.g. "gemini 4 carbon" <-> "gemini carbon")
  const noGen = base.replace(/\b\d+(?:\.\d+)?\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (noGen && noGen !== base) keys.push(noGen);
  return keys;
}

/** Splits a comma-separated markdown list while keeping parenthetical notes attached to their item. */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Parses `https://antigravity.google/docs/models.md` into a lookup map of model
 * capability tiers and defaults so job-chain matching stays accurate as new
 * Antigravity models ship.
 *
 * Uses two signals from the official page:
 * 1. The Orchestrator table: planner models -> `high` (`(default)` preferred);
 *    non-planner executor models -> `medium` (`(default)` preferred) or `low` (`fallback`).
 * 2. The Reasoning model plan-availability table as a fallback for models not
 *    listed in the Orchestrator table (Free/Plus-eligible models -> `medium`,
 *    paid/enterprise-only non-flash models -> `high`).
 */
export function parseAntigravityModelTiers(markdown: string): Map<string, ModelTierInfo> {
  const tiers = new Map<string, ModelTierInfo>();
  const setTier = (rawName: string, info: ModelTierInfo, overwrite = false) => {
    for (const key of modelLookupKeys(rawName)) {
      if (!key || key === 'orchestrator') continue;
      if (overwrite || !tiers.has(key)) {
        tiers.set(key, info);
      }
    }
  };

  const lines = markdown.split(/\r?\n/);

  // Pass 1: Orchestrator role table (planner vs executor)
  const parseOrchestratorCell = (cell: string, role: 'planner' | 'executor') => {
    for (const item of splitTopLevelCommas(cell)) {
      // Extract the bold/linked model name before any italic/parenthetical annotation
      const stripped = item.replace(/_[^_]*_/g, '').replace(/\([^)]*\)/g, '');
      const nameMatch = /\*\*([^*]+)\*\*/.exec(stripped) ?? /\[([^\]]+)\]/.exec(stripped);
      const rawName = (nameMatch?.[1] ?? stripped).trim();
      if (!rawName) continue;
      const isDefault = /\(default\)/i.test(item);
      if (role === 'planner') {
        setTier(rawName, isDefault ? { tier: 'high', preferred: true } : { tier: 'high' }, true);
      } else {
        // Don't downgrade a model already listed as a planner (e.g. Gemini Neon)
        const alreadyPlanner = modelLookupKeys(rawName).some((k) => tiers.get(k)?.tier === 'high');
        if (alreadyPlanner) continue;
        const isFallback = /\bfallback\b/i.test(item);
        const tier: ModelTier = isFallback ? 'low' : 'medium';
        setTier(rawName, isDefault ? { tier, preferred: true } : { tier }, false);
      }
    }
  };

  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue;
    const cols = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cols.length < 3) continue;
    const roleCol = cols[0]!.toLowerCase();
    if (roleCol.includes('orchestrator model') || roleCol.includes('planner')) {
      parseOrchestratorCell(cols[2]!, 'planner');
    } else if (roleCol.includes('executor model') || roleCol === 'executor') {
      parseOrchestratorCell(cols[2]!, 'executor');
    }
  }

  // Pass 2: Reasoning model plan-availability table for any models not in the Orchestrator table
  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue;
    const cols = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cols.length < 3) continue;
    const freeCol = cols[1]!;
    if (!freeCol.includes('✅') && !freeCol.includes('❌')) continue;
    const rawName = cols[0]!;
    const key = normalizeModelLookupKey(rawName);
    if (!key || key === 'orchestrator' || key === 'model') continue;
    if (/\bflash[\s-]?lite\b|\bhaiku\b|\blite\b|\bmini\b|\bnano\b/i.test(key)) {
      setTier(rawName, { tier: 'low' }, false);
    } else if (/\bflash\b|\bsonnet\b/i.test(key)) {
      setTier(rawName, { tier: 'medium' }, false);
    } else if (freeCol.includes('✅')) {
      setTier(rawName, { tier: 'medium' }, false);
    } else {
      setTier(rawName, { tier: 'high' }, false);
    }
  }

  return tiers;
}

/** Attaches online-verified tier/preferred metadata to parsed `agy models` entries. */
export function applyAntigravityModelTiers(
  models: CliModelOption[],
  tiers: Map<string, ModelTierInfo>
): CliModelOption[] {
  if (tiers.size === 0) return models;
  return models.map((m) => {
    if (/\borchestrator\b/i.test(`${m.id} ${m.label}`)) return m;
    const idBase = m.id.replace(AGY_ID_EFFORT_RE, '');
    const candidates = [...modelLookupKeys(m.label), ...modelLookupKeys(idBase)];
    for (const key of candidates) {
      const hit = tiers.get(key);
      if (hit) {
        return hit.preferred ? { ...m, tier: hit.tier, preferred: true } : { ...m, tier: hit.tier };
      }
    }
    return m;
  });
}

/** Fetches Antigravity's public models doc and parses model tiers; returns an empty map on failure. */
export async function fetchAntigravityModelTiers(
  fetchImpl: typeof fetch = fetch
): Promise<Map<string, ModelTierInfo>> {
  try {
    const res = await fetchImpl(ANTIGRAVITY_MODELS_URL, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return new Map();
    return parseAntigravityModelTiers(await res.text());
  } catch {
    return new Map();
  }
}

/** Parses `agy models` output: one `<id>\t<label>` per line. */
export function parseAntigravityModels(output: string): CliModelOption[] {
  const models: CliModelOption[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [id, ...rest] = line.split('\t');
    const cleanId = id?.trim();
    if (!cleanId || rest.length === 0 || /\s/.test(cleanId)) continue;
    models.push({ id: cleanId, label: rest.join('\t').trim() || cleanId });
  }
  return models;
}

/** Lists the models the signed-in Antigravity account can use (`agy models`), enriched with live tier metadata. */
async function fetchAntigravityModels(): Promise<CliModelOption[]> {
  const env = getAugmentedEnv();
  const bin = findBinaryInPath('agy', env);
  if (!bin) return [];
  const [{ stdout }, tiers] = await Promise.all([
    execFileAsync(bin, ['models'], { env, timeout: 30_000, windowsHide: true }),
    fetchAntigravityModelTiers(),
  ]);
  return applyAntigravityModelTiers(parseAntigravityModels(stdout), tiers);
}

/** Parses the `codex debug models` catalog; hidden (internal) models are left out. */
export function parseCodexModels(output: string): CliModelOption[] {
  const start = output.indexOf('{');
  if (start < 0) return [];
  const catalog = JSON.parse(output.slice(start)) as {
    models?: Array<{ slug?: string; display_name?: string; visibility?: string }>;
  };
  return (catalog.models ?? [])
    .filter((m) => m.slug && m.visibility !== 'hide')
    .map((m) => ({ id: m.slug!, label: m.display_name || m.slug! }));
}

/** Lists the models of the installed Codex CLI (`codex debug models`). */
async function fetchCodexModels(): Promise<CliModelOption[]> {
  const env = getAugmentedEnv();
  const bin = findCodexBinary(env);
  if (!bin) return [];
  // The catalog carries each model's instructions, so it is large
  const { stdout } = await execFileAsync(bin, ['debug', 'models'], {
    env,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return parseCodexModels(stdout);
}

/** Public page that lists the current Claude model IDs (no sign-in needed). */
export const CLAUDE_MODELS_URL = 'https://docs.claude.com/en/docs/about-claude/models/overview.md';
const CLAUDE_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
const CLAUDE_ID_RE = /\bclaude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?![-\w])/g;

const capitalize = (word: string) => `${word[0]!.toUpperCase()}${word.slice(1)}`;

function claudeLabel(family: string, major: string, minor: string | undefined): string {
  return `Claude ${capitalize(family)} ${major}${minor ? `.${minor}` : ''}`;
}

/**
 * Finds pinned Claude model IDs (`claude-<family>-<major>[-<minor>]`, no date
 * suffix) in text and returns them newest first within each family.
 */
export function parseClaudeModelIds(text: string): CliModelOption[] {
  const seen = new Map<string, { label: string }>();
  for (const m of text.matchAll(CLAUDE_ID_RE)) {
    const [id, family, major, minor] = m as unknown as [string, string, string, string | undefined];
    if (!seen.has(id)) seen.set(id, { label: claudeLabel(family, major, minor) });
  }
  return sortClaudeModels([...seen.entries()].map(([id, v]) => ({ id, label: v.label })));
}

/** Aliases first, then pinned IDs grouped by family, newest version first. */
export function sortClaudeModels(models: CliModelOption[]): CliModelOption[] {
  const key = (id: string) => {
    const m = /^claude-(\w+)-(\d+)(?:-(\d+))?$/.exec(id);
    if (!m) return { alias: true, fam: CLAUDE_FAMILIES.indexOf(id as never), ver: 0 };
    return { alias: false, fam: CLAUDE_FAMILIES.indexOf(m[1] as never), ver: +m[2]! * 1000 + +(m[3] ?? 0) };
  };
  return [...models].sort((a, b) => {
    const ka = key(a.id);
    const kb = key(b.id);
    if (ka.alias !== kb.alias) return ka.alias ? -1 : 1;
    if (ka.fam !== kb.fam) return ka.fam - kb.fam;
    return kb.ver - ka.ver;
  });
}

/**
 * Settings that point Claude Code at another provider or endpoint, where the
 * first-party model IDs may not exist and the CLI has to resolve the alias.
 */
const OTHER_PROVIDER_ENV = [
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
];

/** The environment plus the `env` blocks of Claude Code's user and project settings. */
function claudeSettingsEnv(env: NodeJS.ProcessEnv, cwd?: string): NodeJS.ProcessEnv {
  const files = [path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')];
  if (cwd) files.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
  const merged = { ...env };
  for (const file of files) {
    try {
      Object.assign(merged, (JSON.parse(readFileSync(file, 'utf8')) as { env?: NodeJS.ProcessEnv }).env);
    } catch {
      // No such file, or not readable as JSON: the CLI gets nothing from it either.
    }
  }
  return merged;
}

/** The newest listed ID that a family alias stands for, or `null` when the CLI must decide. */
function newestForAlias(alias: string, models: CliModelOption[], env: NodeJS.ProcessEnv): string | null {
  if (!(CLAUDE_FAMILIES as readonly string[]).includes(alias)) return null;
  if (env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`] || OTHER_PROVIDER_ENV.some((key) => env[key])) return null;
  return sortClaudeModels(models).find((m) => m.id.startsWith(`claude-${alias}-`))?.id ?? null;
}

/**
 * The `--model` value for a Claude Code turn. The CLI resolves `opus`, `sonnet`
 * and friends to whatever was newest when it was released, so an install that
 * is behind silently runs an older model: pass the newest listed ID instead.
 * Reads only the cached and built-in lists (no network). Anything that is not
 * a family alias, and any alias the user's setup redirects, is left as it is.
 */
export function resolveClaudeModel(
  model: string | null | undefined,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): string | null {
  const name = model?.trim();
  if (!name) return null;
  const cached = memoryCache.get('claude-code') ?? readDiskCache('claude-code');
  const env = claudeSettingsEnv(options.env ?? getAugmentedEnv(), options.cwd);
  return newestForAlias(name, [...CLAUDE_CODE_MODELS, ...(cached?.models ?? [])], env) ?? name;
}

/** Sorts the Claude list and names the version each alias currently stands for. */
export function describeClaudeModels(
  models: CliModelOption[],
  env: NodeJS.ProcessEnv = claudeSettingsEnv(getAugmentedEnv())
): CliModelOption[] {
  return sortClaudeModels(models).map((m) => {
    const newest = newestForAlias(m.id, models, env);
    const version = newest?.slice(`claude-${m.id}-`.length).replace('-', '.');
    return version ? { ...m, label: `${capitalize(m.id)} (latest: ${version})` } : m;
  });
}

/** Reads the pinned model IDs from Anthropic's public models page. */
export async function fetchClaudeModels(fetchImpl: typeof fetch = fetch): Promise<CliModelOption[]> {
  const res = await fetchImpl(CLAUDE_MODELS_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const found = parseClaudeModelIds(await res.text());
  if (found.length === 0) throw new Error('no model IDs found');
  return found;
}

/** Every backend that runs models in the cloud (all but the local one). */
export type CloudBackend = Exclude<SessionBackend, 'lmstudio'>;

export interface ModelSource {
  /** Always offered, even when the source can't be reached. */
  builtIn: CliModelOption[];
  /** Reads the current list: `[]` when there is nothing to read, throws on errors. */
  fetch: () => Promise<CliModelOption[]>;
  /** Display order of the built-in plus fetched models (default: as listed). */
  sort?: (models: CliModelOption[]) => CliModelOption[];
  /** How long to wait after a failed check before trying again. */
  retryMs: number;
}

/**
 * Where each cloud backend's model list comes from. Adding a cloud backend to
 * `SessionBackend` requires an entry here (the type check fails without it);
 * the daily check, disk cache and offline fallback then apply to it too.
 */
export const MODEL_SOURCES: Record<CloudBackend, ModelSource> = {
  'claude-code': {
    builtIn: CLAUDE_CODE_MODELS,
    fetch: () => fetchClaudeModels(),
    sort: (models) => describeClaudeModels(models),
    retryMs: 60 * 60_000,
  },
  antigravity: {
    builtIn: [],
    fetch: fetchAntigravityModels,
    retryMs: 0, // a local CLI call: retry on the next request
  },
  codex: {
    builtIn: [],
    fetch: fetchCodexModels,
    retryMs: 0,
  },
};

export function isCloudBackend(value: string): value is CloudBackend {
  return Object.hasOwn(MODEL_SOURCES, value);
}

const CHECK_EVERY_MS = 24 * 60 * 60_000;

interface ModelCache {
  at: number;
  models: CliModelOption[];
}

export interface ProviderModels {
  models: CliModelOption[];
  error?: string;
}

const memoryCache = new Map<CloudBackend, ModelCache>();
const pending = new Map<CloudBackend, Promise<ProviderModels>>();

function cacheFile(provider: CloudBackend): string {
  return path.join(getLocalCodeHome(), 'cache', `models-${provider}.json`);
}

function readDiskCache(provider: CloudBackend): ModelCache | null {
  try {
    const data = JSON.parse(readFileSync(cacheFile(provider), 'utf8')) as ModelCache;
    return typeof data.at === 'number' && Array.isArray(data.models) ? data : null;
  } catch {
    return null;
  }
}

function writeDiskCache(provider: CloudBackend, cache: ModelCache): void {
  try {
    mkdirSync(path.dirname(cacheFile(provider)), { recursive: true });
    writeFileSync(cacheFile(provider), JSON.stringify(cache), 'utf8');
  } catch {
    // The in-memory copy still works.
  }
}

function withBuiltIn(source: ModelSource, fetched: CliModelOption[]): CliModelOption[] {
  const byId = new Map<string, CliModelOption>();
  for (const m of [...source.builtIn, ...fetched]) if (!byId.has(m.id)) byId.set(m.id, m);
  const models = [...byId.values()];
  return source.sort ? source.sort(models) : models;
}

async function checkModels(
  provider: CloudBackend,
  force: boolean,
  source: ModelSource
): Promise<ProviderModels> {
  const cached = memoryCache.get(provider) ?? readDiskCache(provider);
  if (!force && cached && Date.now() - cached.at < CHECK_EVERY_MS) {
    memoryCache.set(provider, cached);
    return { models: withBuiltIn(source, cached.models) };
  }
  let error: string | undefined;
  try {
    const found = await source.fetch();
    if (found.length > 0) {
      const next = { at: Date.now(), models: found };
      memoryCache.set(provider, next);
      writeDiskCache(provider, next);
      return { models: withBuiltIn(source, found) };
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // Keep the last good list and try again after the source's retry delay.
  const kept = cached?.models ?? [];
  memoryCache.set(provider, { at: Date.now() - CHECK_EVERY_MS + source.retryMs, models: kept });
  const models = withBuiltIn(source, kept);
  return error && (force || models.length === 0) ? { models, error } : { models };
}

/**
 * Lists a cloud backend's models. New ones are looked for at most once a day
 * (cached in memory and in `<data>/cache/models-<backend>.json`); `force`
 * checks right away. On failure the last good list or the built-in one is used.
 */
export function listProviderModels(
  provider: CloudBackend,
  force = false,
  source: ModelSource = MODEL_SOURCES[provider]
): Promise<ProviderModels> {
  let request = pending.get(provider);
  if (!request) {
    request = checkModels(provider, force, source).finally(() => pending.delete(provider));
    pending.set(provider, request);
  }
  return request;
}

/** Drops a backend's cached list, e.g. after signing in to another account. */
export function forgetProviderModels(provider: CloudBackend): void {
  memoryCache.delete(provider);
  rmSync(cacheFile(provider), { force: true });
}

/** Test hook: forget the in-memory lists (the disk cache stays). */
export function resetModelsMemoryCache(): void {
  memoryCache.clear();
}
