import crypto from 'node:crypto';
import type { MessageAttachment } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';

/**
 * Queued messages: sent automatically once no other chat is running in their folder
 * (Turn file tracking), or, with `waitForRepo`, once every chat and job chain of the repo is done. Stored in the settings table (`meta:turnQueue`) so they survive a restart.
 */

export const MAX_QUEUED_TURNS = 100;
export const MAX_QUEUED_PROMPT_LENGTH = 100_000;

const META_KEY = 'turnQueue';

export interface QueuedTurn {
  id: string;
  sessionId: string;
  prompt: string;
  modelId?: string;
  attachments?: MessageAttachment[];
  createdAt: number;
  /** Queued from the busy card: waits for every chat and job chain of the repo, not only the folder. */
  waitForRepo?: boolean;
  /** Chains it waits for; one of these keeps holding it even after it pauses. */
  afterChains?: string[];
}

export interface TurnQueueUpdatedEvent {
  type: 'turn_queue_updated';
  queue: QueuedTurn[];
  /** Set when a queued message could not be started; it is removed from the queue. */
  failed?: { sessionId: string; prompt: string; error: string };
}

type QueueListener = (event: TurnQueueUpdatedEvent) => void;

export class TurnQueueError extends Error {}

export class TurnQueue {
  private items: QueuedTurn[];
  private readonly listeners = new Set<QueueListener>();

  constructor(private readonly db: LocalCodeDatabase) {
    this.items = sanitize(db.getMeta<unknown>(META_KEY));
  }

  /** Oldest first. */
  list(): QueuedTurn[] {
    return this.items.map((i) => ({ ...i }));
  }

  add(
    sessionId: string,
    prompt: string,
    modelId?: string,
    attachments: MessageAttachment[] = [],
    repoWait?: { afterChains: string[] }
  ): QueuedTurn {
    if (!sessionId) throw new TurnQueueError('sessionId is required.');
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text && attachments.length === 0) throw new TurnQueueError('prompt or at least one attachment is required.');
    if (text.length > MAX_QUEUED_PROMPT_LENGTH) throw new TurnQueueError('The message is too long to queue.');
    if (this.items.length >= MAX_QUEUED_TURNS) throw new TurnQueueError('Too many queued messages.');
    const item: QueuedTurn = {
      id: `q_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      prompt: text,
      modelId: modelId || undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt: Date.now(),
      ...(repoWait ? { waitForRepo: true, afterChains: [...repoWait.afterChains] } : {}),
    };
    this.items.push(item);
    this.changed();
    return { ...item };
  }

  /** Remembers chains a waiting message has seen (they keep holding it if they pause later). */
  waitAfter(id: string, chainIds: readonly string[]): void {
    const item = this.items.find((i) => i.id === id);
    const added = chainIds.filter((c) => !item?.afterChains?.includes(c));
    if (!item || added.length === 0) return;
    item.afterChains = [...(item.afterChains ?? []), ...added];
    this.changed();
  }

  /** Removes one entry; returns it, or null when it was already gone. */
  remove(id: string): QueuedTurn | null {
    const index = this.items.findIndex((i) => i.id === id);
    if (index < 0) return null;
    const [item] = this.items.splice(index, 1);
    this.changed();
    return item!;
  }

  /** Removes several entries at once (one update event). */
  removeMany(ids: string[]): void {
    const drop = new Set(ids);
    const before = this.items.length;
    this.items = this.items.filter((i) => !drop.has(i.id));
    if (this.items.length !== before) this.changed();
  }

  /** A queued message (already taken off the queue) could not be started. */
  reportFailure(failed: NonNullable<TurnQueueUpdatedEvent['failed']>): void {
    this.changed(failed);
  }

  removeSession(sessionId: string): void {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.sessionId !== sessionId);
    if (this.items.length !== before) this.changed();
  }

  subscribe(listener: QueueListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(failed?: TurnQueueUpdatedEvent['failed']): void {
    this.db.setMeta(META_KEY, this.items);
    const event: TurnQueueUpdatedEvent = { type: 'turn_queue_updated', queue: this.list(), ...(failed ? { failed } : {}) };
    for (const listener of this.listeners) listener(event);
  }
}

/** Joins merged queued messages into one turn prompt. */
export const QUEUED_MESSAGE_SEPARATOR = '\n\n---\n\n';

/**
 * Messages queued for the same chat are sent together as one turn, in order, so the model
 * answers them at once. A message is sent alone when it is a `/command`, uses another model
 * than the first one, or would make the joined text too long.
 */
export function queuedBatch(queue: QueuedTurn[], first: QueuedTurn): QueuedTurn[] {
  const batch = [first];
  if (isCommand(first.prompt)) return batch;
  let length = first.prompt.length;
  for (const item of queue) {
    if (item.id === first.id || item.sessionId !== first.sessionId || item.createdAt < first.createdAt) continue;
    if (isCommand(item.prompt) || (item.modelId ?? '') !== (first.modelId ?? '')) break;
    // A follow-up and a message waiting for the whole repo are sent at different times
    if (Boolean(item.waitForRepo) !== Boolean(first.waitForRepo)) break;
    length += QUEUED_MESSAGE_SEPARATOR.length + item.prompt.length;
    if (length > MAX_QUEUED_PROMPT_LENGTH) break;
    batch.push(item);
  }
  return batch;
}

export function mergeQueuedBatch(batch: QueuedTurn[]): { prompt: string; attachments: MessageAttachment[] } {
  return {
    prompt: batch.map((i) => i.prompt).filter(Boolean).join(QUEUED_MESSAGE_SEPARATOR),
    attachments: batch.flatMap((i) => i.attachments ?? []),
  };
}

function isCommand(prompt: string): boolean {
  return prompt.trimStart().startsWith('/');
}

function sanitize(raw: unknown): QueuedTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedTurn[] = [];
  for (const value of raw) {
    const v = value as Partial<QueuedTurn> | null;
    if (!v || typeof v.id !== 'string' || typeof v.sessionId !== 'string' || typeof v.prompt !== 'string') continue;
    out.push({
      id: v.id,
      sessionId: v.sessionId,
      prompt: v.prompt,
      modelId: typeof v.modelId === 'string' ? v.modelId : undefined,
      attachments: Array.isArray(v.attachments) ? v.attachments : undefined,
      createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
      ...(v.waitForRepo === true
        ? {
            waitForRepo: true,
            afterChains: Array.isArray(v.afterChains) ? v.afterChains.filter((c): c is string => typeof c === 'string') : [],
          }
        : {}),
    });
  }
  return out.slice(0, MAX_QUEUED_TURNS);
}
