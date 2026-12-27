import type { LocalCodeDatabase } from '../db/database.js';

/**
 * Composer drafts shared by every window and paired device (PC, phone remote).
 * Stored in the settings table (`meta:composerDrafts`) so they survive a restart.
 */

export const MAX_DRAFT_LENGTH = 100_000;
export const MAX_DRAFT_KEY_LENGTH = 200;
export const MAX_DRAFTS = 500;

const META_KEY = 'composerDrafts';

export interface StoredDraft {
  text: string;
  updatedAt: number;
}

export interface DraftUpdatedEvent {
  type: 'draft_updated';
  key: string;
  /** Empty when the draft was cleared */
  text: string;
  updatedAt: number;
  /** Window that made the change, so it can ignore its own echo */
  clientId?: string;
}

type DraftListener = (event: DraftUpdatedEvent) => void;

export class DraftError extends Error {}

export class DraftStore {
  private drafts: Record<string, StoredDraft>;
  private readonly listeners = new Set<DraftListener>();

  constructor(private readonly db: LocalCodeDatabase) {
    this.drafts = sanitize(db.getMeta<unknown>(META_KEY));
  }

  list(): Record<string, StoredDraft> {
    return { ...this.drafts };
  }

  /** Sets (or, with empty text, clears) a draft and tells every connected window. */
  set(key: string, text: string, clientId?: string): DraftUpdatedEvent {
    if (!key || key.length > MAX_DRAFT_KEY_LENGTH) throw new DraftError('Invalid draft key.');
    if (typeof text !== 'string') throw new DraftError('Draft text must be a string.');
    const value = text.slice(0, MAX_DRAFT_LENGTH);
    const updatedAt = Date.now();
    if (value.trim().length === 0) {
      if (!(key in this.drafts) && value.length === 0) return { type: 'draft_updated', key, text: '', updatedAt, clientId };
      delete this.drafts[key];
    } else {
      this.drafts[key] = { text: value, updatedAt };
      this.trim();
    }
    this.persist();
    const event: DraftUpdatedEvent = { type: 'draft_updated', key, text: key in this.drafts ? value : '', updatedAt, clientId };
    for (const listener of this.listeners) listener(event);
    return event;
  }

  remove(key: string): void {
    if (key in this.drafts) this.set(key, '');
  }

  subscribe(listener: DraftListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Keeps only the newest drafts so the table can't grow without end. */
  private trim(): void {
    const keys = Object.keys(this.drafts);
    if (keys.length <= MAX_DRAFTS) return;
    keys.sort((a, b) => this.drafts[a]!.updatedAt - this.drafts[b]!.updatedAt);
    for (const key of keys.slice(0, keys.length - MAX_DRAFTS)) delete this.drafts[key];
  }

  private persist(): void {
    this.db.setMeta(META_KEY, this.drafts);
  }
}

function sanitize(raw: unknown): Record<string, StoredDraft> {
  const out: Record<string, StoredDraft> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as Partial<StoredDraft> | null;
    if (v && typeof v.text === 'string' && v.text.length > 0) {
      out[key] = { text: v.text, updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0 };
    }
  }
  return out;
}
