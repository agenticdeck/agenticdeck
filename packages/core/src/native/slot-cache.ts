import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLocalCodeHome } from '../config/paths.js';

export const SLOT_SAVE_PATH_FLAG = '--slot-save-path';
export const SLOTS_FLAG = '--slots';
export const CACHE_REUSE_FLAG = '--cache-reuse';
export const DEFAULT_CACHE_REUSE_MIN = 256;

const GIB = 1024 ** 3;
const SMALL_RAM_THRESHOLD_BYTES = 16 * GIB;
const SMALL_RAM_MAX_BYTES = 2 * GIB;
const LARGE_RAM_MAX_BYTES = 4 * GIB;
const DEFAULT_SLOT_HTTP_TIMEOUT_MS = 30_000;
const SLOT_HASH_LENGTH = 16;
const MAX_SESSION_PREFIX_LENGTH = 40;

export interface SlotCacheKey {
  sessionId: string;
  modelId: string;
  kvQuant: 'f16' | 'q8_0';
  contextLength: number;
  engineTag: string;
}

export interface SlotHttpOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SlotHttpResult {
  ok: boolean;
  unsupported?: boolean;
  error?: string;
}

/** True if the user's extra arguments already set `--slot-save-path`. */
export function controlsSlotSave(extraArgs: string[]): boolean {
  return extraArgs.some((arg) => arg.split('=')[0] === SLOT_SAVE_PATH_FLAG);
}

/** True if the user's extra arguments already set `--cache-reuse`. */
export function controlsCacheReuse(extraArgs: string[]): boolean {
  return extraArgs.some((arg) => arg.split('=')[0] === CACHE_REUSE_FLAG);
}

/** Whether the installed llama-server lists `--slot-save-path`. */
export function engineSupportsSlotSave(flags: Set<string>): boolean {
  return flags.has(SLOT_SAVE_PATH_FLAG);
}

/** Whether the installed llama-server lists `--slots`. */
export function engineSupportsSlots(flags: Set<string>): boolean {
  return flags.has(SLOTS_FLAG);
}

/** Whether the installed llama-server lists `--cache-reuse`. */
export function engineSupportsCacheReuse(flags: Set<string>): boolean {
  return flags.has(CACHE_REUSE_FLAG);
}

/** Default directory for persisted llama-server KV-cache slot files. */
export function getKvSlotsDir(): string {
  return path.join(getLocalCodeHome(), 'kv-slots');
}

/**
 * Strict disk cap for KV-cache slot files:
 * 2 GiB on machines with <= 16 GiB RAM (e.g. Steam Deck), 4 GiB on larger machines.
 */
export function slotCacheMaxBytes(totalMemBytes: number = os.totalmem()): number {
  return totalMemBytes <= SMALL_RAM_THRESHOLD_BYTES ? SMALL_RAM_MAX_BYTES : LARGE_RAM_MAX_BYTES;
}

/** Flat, path-traversal-safe prefix derived from a session id. */
function safeSessionPrefix(sessionId: string): string {
  const cleaned = sessionId
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, MAX_SESSION_PREFIX_LENGTH);
  return cleaned || 'session';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns a deterministic, flat, path-traversal-safe filename
 * `<safeSessionPrefix>-<sha256-16hex>.bin` so incompatible model/KV/context/engine
 * combinations never collide and per-session cleanup is straightforward.
 */
export function slotFilenameFor(input: SlotCacheKey): string {
  const prefix = safeSessionPrefix(input.sessionId);
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([input.sessionId, input.modelId, input.kvQuant, input.contextLength, input.engineTag]))
    .digest('hex')
    .slice(0, SLOT_HASH_LENGTH);
  return `${prefix}-${digest}.bin`;
}

/**
 * Evicts the least-recently-used `.bin` files (by `mtimeMs`) in `dir` until total
 * size is `<= maxBytes`. Never deletes `keepFilename`. Safely ignores missing dirs / ENOENT.
 */
export async function pruneSlotCache(
  dir: string,
  maxBytes: number,
  keepFilename?: string,
): Promise<{ removed: number; totalBytes: number }> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed: 0, totalBytes: 0 };
    }
    throw err;
  }

  const files: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.endsWith('.bin')) continue;
    try {
      const stat = await fs.stat(path.join(dir, name));
      if (!stat.isFile()) continue;
      files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes <= maxBytes) {
    return { removed: 0, totalBytes };
  }

  const removable = files
    .filter((f) => f.name !== keepFilename)
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  let removed = 0;
  for (const file of removable) {
    if (totalBytes <= maxBytes) break;
    try {
      await fs.unlink(path.join(dir, file.name));
      totalBytes -= file.size;
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  return { removed, totalBytes };
}

/** Removes `.bin` slot files matching the given session's safe prefix. */
export async function removeSessionSlots(dir: string, sessionId: string): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }

  const prefix = safeSessionPrefix(sessionId);
  const pattern = new RegExp(`^${escapeRegExp(prefix)}-[0-9a-f]{${SLOT_HASH_LENGTH}}\\.bin$`);
  let removed = 0;
  for (const name of entries) {
    if (!pattern.test(name)) continue;
    try {
      await fs.unlink(path.join(dir, name));
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return removed;
}

/** Updates a slot file's `atime`/`mtime` to mark recent use (best-effort). */
export async function touchSlotFile(dir: string, filename: string): Promise<void> {
  try {
    const now = new Date();
    await fs.utimes(path.join(dir, filename), now, now);
  } catch {
    // Best-effort LRU touch; ignore missing files or permission errors.
  }
}

function buildSlotSignal(opts?: SlotHttpOptions): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_SLOT_HTTP_TIMEOUT_MS);
  return opts?.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal;
}

async function postSlotAction(
  action: 'save' | 'restore',
  baseUrl: string,
  filename: string,
  opts?: SlotHttpOptions,
): Promise<SlotHttpResult> {
  const url = `${baseUrl.replace(/\/+$/, '')}/slots/0?action=${action}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename }),
      signal: buildSlotSignal(opts),
    });
    if (res.status === 404 || res.status === 501) {
      return { ok: false, unsupported: true };
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).trim().slice(0, 200);
      return { ok: false, error: detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Saves slot 0's KV cache to `filename` inside the server's `--slot-save-path`. */
export function saveSlot(baseUrl: string, filename: string, opts?: SlotHttpOptions): Promise<SlotHttpResult> {
  return postSlotAction('save', baseUrl, filename, opts);
}

/** Restores slot 0's KV cache from `filename` inside the server's `--slot-save-path`. */
export function restoreSlot(baseUrl: string, filename: string, opts?: SlotHttpOptions): Promise<SlotHttpResult> {
  return postSlotAction('restore', baseUrl, filename, opts);
}
