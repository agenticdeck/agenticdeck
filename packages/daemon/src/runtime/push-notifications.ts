import crypto from 'node:crypto';

/**
 * Opt-in local-first push notifications for Phone Remote (Phase 14b).
 *
 * Supports two direct channels with zero AgenticDeck cloud relay:
 *  1. `ntfy` (public https://ntfy.sh/<topic> or self-hosted server).
 *  2. Standard local VAPID Web Push (ES256 JWT + RFC 8291 `aes128gcm`),
 *     implemented with Node's built-in `node:crypto` (zero extra deps).
 */

export const PUSH_FETCH_TIMEOUT_MS = 8_000;
export const DEFAULT_DEDUPE_WINDOW_MS = 30_000;
export const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@agenticdeck.local';
export const MAX_DEDUPE_ENTRIES = 500;
const RECORD_SIZE = 4096;

export type PushEventKind =
  | 'approval'
  | 'chain_pause'
  | 'turn_error'
  | 'plan_needs_you'
  | 'plan_finished'
  | 'test';

export interface PushNotificationsConfig {
  enabled: boolean;
  ntfyUrl: string;
  ntfyToken?: string;
  webPushEnabled: boolean;
  onApproval: boolean;
  onChainPause: boolean;
  onTurnError: boolean;
  onPlanAlert: boolean;
}

export const DEFAULT_PUSH_CONFIG: PushNotificationsConfig = {
  enabled: false,
  ntfyUrl: '',
  webPushEnabled: false,
  onApproval: true,
  onChainPause: true,
  onTurnError: true,
  onPlanAlert: true,
};

export interface WebPushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface WebPushSubscriptionRecord {
  id: string;
  endpoint: string;
  keys: WebPushSubscriptionKeys;
  userAgent?: string;
  createdAt: number;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushPayload {
  title: string;
  body: string;
  kind: PushEventKind;
  priority?: 1 | 2 | 3 | 4 | 5;
  tags?: string[];
  url?: string;
  sessionId?: string;
  chainId?: string;
  planSlug?: string;
  phaseId?: string;
  tag?: string;
  timestamp?: number;
}

export interface PushDispatchResult {
  channel: 'ntfy' | 'web_push';
  ok: boolean;
  status?: number;
  error?: string;
  expired?: boolean;
  endpoint?: string;
  subscriptionId?: string;
}

export type PushAlertEvent =
  | {
      kind: 'approval';
      sessionId: string;
      title?: string;
      body?: string;
      url?: string;
    }
  | {
      kind: 'chain_pause';
      chainId: string;
      reason: 'paused' | 'merge_conflict' | 'verify_failed' | (string & {});
      sessionId?: string;
      title?: string;
      body?: string;
      url?: string;
    }
  | {
      kind: 'turn_error';
      sessionId: string;
      title?: string;
      body?: string;
      url?: string;
    }
  | {
      kind: 'plan_needs_you';
      workspaceId: string;
      slug: string;
      reason: string;
      planTitle?: string;
      phaseId?: string;
      title?: string;
      body?: string;
      url?: string;
    }
  | {
      kind: 'plan_finished';
      workspaceId: string;
      slug: string;
      planTitle?: string;
      title?: string;
      body?: string;
      url?: string;
    };

export interface PushAlertSource {
  subscribe(listener: (event: PushAlertEvent) => void): () => void;
}

export interface PushNotificationServiceOptions {
  getConfig: () => PushNotificationsConfig;
  getSubscriptions: () => WebPushSubscriptionRecord[];
  removeSubscription?: (idOrEndpoint: string) => void;
  getVapidKeys: () => VapidKeys;
  fetchFn?: typeof fetch;
  now?: () => number;
  dedupeWindowMs?: number;
  onError?: (err: unknown) => void;
}

export function normalizePushConfig(raw: unknown): PushNotificationsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PUSH_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const ntfyUrl = typeof obj.ntfyUrl === 'string' ? obj.ntfyUrl.trim() : '';
  const ntfyToken =
    typeof obj.ntfyToken === 'string' && obj.ntfyToken.trim().length > 0
      ? obj.ntfyToken.trim()
      : undefined;

  const config: PushNotificationsConfig = {
    enabled: Boolean(obj.enabled),
    ntfyUrl,
    webPushEnabled: Boolean(obj.webPushEnabled),
    onApproval: typeof obj.onApproval === 'boolean' ? obj.onApproval : true,
    onChainPause: typeof obj.onChainPause === 'boolean' ? obj.onChainPause : true,
    onTurnError: typeof obj.onTurnError === 'boolean' ? obj.onTurnError : true,
    onPlanAlert: typeof obj.onPlanAlert === 'boolean' ? obj.onPlanAlert : true,
  };
  if (ntfyToken) config.ntfyToken = ntfyToken;
  return config;
}

/**
 * Strictly validates an `ntfy` publish URL (http/https with a non-empty topic path).
 */
export function validateNtfyUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'ntfy URL must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'ntfy URL is empty.' };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: 'ntfy URL must not contain whitespace or control characters.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'ntfy URL is not a valid URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'ntfy URL must use http:// or https://.' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'ntfy URL must include a hostname.' };
  }

  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { ok: false, error: 'ntfy URL must include a topic path (e.g. https://ntfy.sh/my-topic).' };
  }
  // Reject path traversal segments in topic path.
  if (segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, error: 'ntfy URL topic path is invalid.' };
  }

  // Strip trailing slashes and drop any fragment.
  parsed.hash = '';
  const normalized = parsed.toString().replace(/\/+$/, '');
  return { ok: true, url: normalized };
}

function sanitizeHeaderValue(value: string, maxLen = 250): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLen);
}

function toBase64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

function fromBase64Url(str: string): Buffer {
  return Buffer.from(str, 'base64url');
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * POSTs a notification to an `ntfy` URL/topic with optional Bearer token.
 * Bounded by an 8-second timeout and never throws unhandled errors.
 */
export async function sendNtfyNotification(
  config: Pick<PushNotificationsConfig, 'ntfyUrl' | 'ntfyToken'>,
  payload: PushPayload,
  fetchFn: typeof fetch = fetch,
): Promise<PushDispatchResult> {
  const validated = validateNtfyUrl(config.ntfyUrl);
  if (!validated.ok) {
    return { channel: 'ntfy', ok: false, error: validated.error };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: sanitizeHeaderValue(payload.title || 'AgenticDeck'),
    Priority: String(payload.priority ?? 3),
  };

  if (payload.tags && payload.tags.length > 0) {
    const cleanTags = payload.tags
      .map((t) => sanitizeHeaderValue(t, 64))
      .filter((t) => t.length > 0);
    if (cleanTags.length > 0) {
      headers.Tags = cleanTags.join(',');
    }
  }

  if (payload.url) {
    try {
      const clickUrl = new URL(payload.url);
      if (clickUrl.protocol === 'http:' || clickUrl.protocol === 'https:') {
        headers.Click = clickUrl.toString();
      }
    } catch {
      // Relative URLs are intended for the PWA service worker; omit Click header for ntfy.
    }
  }

  const token = config.ntfyToken?.trim();
  if (token) {
    headers.Authorization = `Bearer ${sanitizeHeaderValue(token, 1024)}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PUSH_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchFn(validated.url, {
      method: 'POST',
      headers,
      body: payload.body || '',
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        channel: 'ntfy',
        ok: false,
        status: response.status,
        error: `ntfy returned HTTP ${response.status}`,
      };
    }
    return { channel: 'ntfy', ok: true, status: response.status };
  } catch (err) {
    return { channel: 'ntfy', ok: false, error: errorMessage(err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Zero-dependency local VAPID Web Push (ES256 JWT + RFC 8291 aes128gcm)
// ---------------------------------------------------------------------------

/**
 * Generates a P-256 VAPID key pair encoded as raw base64url values:
 * - `publicKey`: 65-byte uncompressed EC point (`0x04 || x || y`)
 * - `privateKey`: 32-byte private scalar `d`
 */
export function generateVapidKeys(subject: string = DEFAULT_VAPID_SUBJECT): VapidKeys {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  if (!pubJwk.x || !pubJwk.y || !privJwk.d) {
    throw new Error('Failed to export P-256 VAPID key pair.');
  }

  const rawPublic = Buffer.concat([
    Buffer.from([0x04]),
    fromBase64Url(pubJwk.x),
    fromBase64Url(pubJwk.y),
  ]);
  const rawPrivate = fromBase64Url(privJwk.d);

  return {
    publicKey: toBase64Url(rawPublic),
    privateKey: toBase64Url(rawPrivate),
    subject,
  };
}

function importVapidPrivateKey(vapidKeys: VapidKeys): crypto.KeyObject {
  const pubRaw = fromBase64Url(vapidKeys.publicKey);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error('Invalid VAPID public key: expected 65-byte uncompressed P-256 point.');
  }
  const privRaw = fromBase64Url(vapidKeys.privateKey);
  if (privRaw.length !== 32) {
    throw new Error('Invalid VAPID private key: expected 32-byte P-256 scalar.');
  }

  return crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(pubRaw.subarray(1, 33)),
      y: toBase64Url(pubRaw.subarray(33, 65)),
      d: toBase64Url(privRaw),
    },
    format: 'jwk',
  });
}

/**
 * Signs an ES256 VAPID JWT for the push service origin.
 */
export function createVapidJwt(
  audience: string,
  subject: string,
  vapidKeys: VapidKeys,
  expSeconds?: number,
): string {
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = expSeconds ?? Math.floor(Date.now() / 1000) + 12 * 3600;
  const body = toBase64Url(Buffer.from(JSON.stringify({ aud: audience, exp, sub: subject })));
  const signingInput = `${header}.${body}`;

  const key = importVapidPrivateKey(vapidKeys);
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${toBase64Url(signature)}`;
}

export function buildVapidAuthHeader(
  endpoint: string,
  vapidKeys: VapidKeys,
  expSeconds?: number,
): string {
  const audience = new URL(endpoint).origin;
  const jwt = createVapidJwt(audience, vapidKeys.subject || DEFAULT_VAPID_SUBJECT, vapidKeys, expSeconds);
  return `vapid t=${jwt}, k=${vapidKeys.publicKey}`;
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function hkdfExtract(salt: Buffer, ikm: Buffer): Buffer {
  return hmacSha256(salt, ikm);
}

function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  if (length > 32) {
    throw new Error('HKDF-Expand length > 32 is not implemented for SHA-256 Web Push.');
  }
  return hmacSha256(prk, Buffer.concat([info, Buffer.from([0x01])])).subarray(0, length);
}

/**
 * Encrypts a Web Push payload according to RFC 8291 (`aes128gcm`) and RFC 8188.
 */
export function encryptWebPushPayload(
  plaintext: string | Uint8Array,
  subscriptionKeys: WebPushSubscriptionKeys,
  saltOverride?: Buffer,
  serverPrivateKeyOverride?: Buffer,
): Buffer {
  const uaPublic = fromBase64Url(subscriptionKeys.p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid subscription p256dh key: expected 65-byte uncompressed P-256 point.');
  }
  const authSecret = fromBase64Url(subscriptionKeys.auth);
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscription auth secret: expected 16 bytes.');
  }

  const serverEcdh = crypto.createECDH('prime256v1');
  if (serverPrivateKeyOverride) {
    serverEcdh.setPrivateKey(serverPrivateKeyOverride);
  } else {
    serverEcdh.generateKeys();
  }
  const asPublic = serverEcdh.getPublicKey(); // 65 bytes uncompressed
  const ecdhSecret = serverEcdh.computeSecret(uaPublic);

  const salt = saltOverride ? Buffer.from(saltOverride) : crypto.randomBytes(16);
  if (salt.length !== 16) {
    throw new Error('Invalid salt: expected 16 bytes.');
  }

  // RFC 8291 key schedule
  const prkKey = hkdfExtract(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);

  // RFC 8188 content encryption key & nonce
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  // Single-record payload with RFC 8188 final delimiter byte 0x02
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const padded = Buffer.concat([plainBuf, Buffer.from([0x02])]);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 header: salt (16B) || rs (4B BE) || idlen (1B) || keyid (65B asPublic)
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);

  return Buffer.concat([header, asPublic, ciphertext]);
}

/**
 * Sends a VAPID-authenticated, RFC 8291 `aes128gcm`-encrypted Web Push message.
 * Marks 404/410 responses with `expired: true` so callers can prune dead subscriptions.
 * Never throws unhandled errors.
 */
export async function sendWebPushNotification(
  subscription: WebPushSubscriptionRecord,
  payload: PushPayload,
  vapidKeys: VapidKeys,
  fetchFn: typeof fetch = fetch,
): Promise<PushDispatchResult> {
  const baseResult = {
    channel: 'web_push' as const,
    endpoint: subscription.endpoint,
    subscriptionId: subscription.id,
  };

  let endpointUrl: URL;
  try {
    endpointUrl = new URL(subscription.endpoint);
  } catch {
    return { ...baseResult, ok: false, error: 'Invalid Web Push endpoint URL.' };
  }
  if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') {
    return { ...baseResult, ok: false, error: 'Web Push endpoint must use http:// or https://.' };
  }

  let body: Buffer;
  let authorization: string;
  try {
    const json = JSON.stringify({
      title: payload.title,
      body: payload.body,
      kind: payload.kind,
      tag: payload.tag,
      url: payload.url,
      sessionId: payload.sessionId,
      chainId: payload.chainId,
      ...(payload.planSlug ? { planSlug: payload.planSlug } : {}),
      ...(payload.phaseId ? { phaseId: payload.phaseId } : {}),
      timestamp: payload.timestamp ?? Date.now(),
    });
    body = encryptWebPushPayload(json, subscription.keys);
    authorization = buildVapidAuthHeader(subscription.endpoint, vapidKeys);
  } catch (err) {
    return { ...baseResult, ok: false, error: errorMessage(err) };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PUSH_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchFn(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        'Content-Length': String(body.length),
        TTL: '86400',
        Urgency: payload.priority && payload.priority >= 4 ? 'high' : 'normal',
      },
      body: new Uint8Array(body),
      signal: controller.signal,
    });

    if (response.status === 404 || response.status === 410) {
      return {
        ...baseResult,
        ok: false,
        status: response.status,
        expired: true,
        error: `Push subscription expired (HTTP ${response.status})`,
      };
    }

    if (!response.ok) {
      return {
        ...baseResult,
        ok: false,
        status: response.status,
        error: `Push service returned HTTP ${response.status}`,
      };
    }

    return { ...baseResult, ok: true, status: response.status };
  } catch (err) {
    return { ...baseResult, ok: false, error: errorMessage(err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// PushNotificationService
// ---------------------------------------------------------------------------

function buildPayloadFromEvent(event: PushAlertEvent, now: number): PushPayload {
  switch (event.kind) {
    case 'approval':
      return {
        title: event.title || 'Approval needed',
        body: event.body || 'A chat is waiting for tool approval.',
        kind: 'approval',
        priority: 4,
        tags: ['warning', 'robot'],
        sessionId: event.sessionId,
        tag: `approval:${event.sessionId}`,
        url: event.url || `/?session=${encodeURIComponent(event.sessionId)}`,
        timestamp: now,
      };
    case 'chain_pause': {
      const reasonLabel =
        event.reason === 'merge_conflict'
          ? 'Merge conflict'
          : event.reason === 'verify_failed'
            ? 'Verification failed'
            : event.reason === 'sensitive_changes'
              ? 'Sensitive changes need review'
              : event.reason === 'ci_failed'
                ? 'CI checks failed'
              : 'Chain paused';
      return {
        title: event.title || `Job chain: ${reasonLabel}`,
        body: event.body || `Job chain paused (${event.reason}).`,
        kind: 'chain_pause',
        priority:
          event.reason === 'merge_conflict' ||
          event.reason === 'verify_failed' ||
          event.reason === 'sensitive_changes' ||
          event.reason === 'ci_failed'
            ? 4
            : 3,
        tags: ['pause_button', 'chains'],
        chainId: event.chainId,
        sessionId: event.sessionId,
        tag: `chain_pause:${event.chainId}:${event.reason}`,
        url:
          event.url ||
          (event.sessionId ? `/?session=${encodeURIComponent(event.sessionId)}` : '/'),
        timestamp: now,
      };
    }
    case 'turn_error':
      return {
        title: event.title || 'Turn failed',
        body: event.body || 'An agent turn stopped with an error.',
        kind: 'turn_error',
        priority: 4,
        tags: ['x', 'robot'],
        sessionId: event.sessionId,
        tag: `turn_error:${event.sessionId}`,
        url: event.url || `/?session=${encodeURIComponent(event.sessionId)}`,
        timestamp: now,
      };
    case 'plan_needs_you': {
      const label = event.planTitle?.trim() || event.slug;
      const defaultBody = event.phaseId
        ? `${event.phaseId} paused (${event.reason}).`
        : `Plan stopped (${event.reason}).`;
      return {
        title: event.title || `Plan needs you: ${label}`,
        body: event.body || defaultBody,
        kind: 'plan_needs_you',
        priority: 4,
        tags: ['warning', 'memo'],
        planSlug: event.slug,
        phaseId: event.phaseId,
        tag: `plan_needs_you:${event.workspaceId}:${event.slug}:${event.reason}`,
        url: event.url || '/',
        timestamp: now,
      };
    }
    case 'plan_finished': {
      const label = event.planTitle?.trim() || event.slug;
      return {
        title: event.title || `Plan finished: ${label}`,
        body: event.body || `All phases of "${label}" are done.`,
        kind: 'plan_finished',
        priority: 3,
        tags: ['white_check_mark', 'memo'],
        planSlug: event.slug,
        tag: `plan_finished:${event.workspaceId}:${event.slug}`,
        url: event.url || '/',
        timestamp: now,
      };
    }
  }
}

function dedupeKeyForEvent(event: PushAlertEvent): string {
  switch (event.kind) {
    case 'approval':
      return `approval:${event.sessionId}`;
    case 'chain_pause':
      return `chain_pause:${event.chainId}:${event.reason}`;
    case 'turn_error':
      return `turn_error:${event.sessionId}`;
    case 'plan_needs_you':
      return `plan_needs_you:${event.workspaceId}:${event.slug}:${event.reason}`;
    case 'plan_finished':
      return `plan_finished:${event.workspaceId}:${event.slug}`;
  }
}

function isEventEnabled(config: PushNotificationsConfig, event: PushAlertEvent): boolean {
  if (!config.enabled) return false;
  switch (event.kind) {
    case 'approval':
      return config.onApproval;
    case 'chain_pause':
      return config.onChainPause;
    case 'turn_error':
      return config.onTurnError;
    case 'plan_needs_you':
    case 'plan_finished':
      return config.onPlanAlert;
  }
}

export class PushNotificationService {
  private readonly lastSentAt = new Map<string, number>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly now: () => number;
  private readonly dedupeWindowMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: PushNotificationServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Subscribes to a lightweight alert event source. Errors during dispatch are
   * caught and forwarded to `onError` so emitters are never disrupted.
   */
  attach(source: PushAlertSource): () => void {
    const unsubscribe = source.subscribe((event) => {
      void this.handleEvent(event).catch((err) => {
        this.options.onError?.(err);
      });
    });
    this.unsubscribers.push(unsubscribe);
    return () => {
      unsubscribe();
      const idx = this.unsubscribers.indexOf(unsubscribe);
      if (idx >= 0) this.unsubscribers.splice(idx, 1);
    };
  }

  async handleEvent(event: PushAlertEvent): Promise<PushDispatchResult[]> {
    const config = this.options.getConfig();
    if (!isEventEnabled(config, event)) {
      return [];
    }

    const now = this.now();
    const key = dedupeKeyForEvent(event);
    const prev = this.lastSentAt.get(key);
    if (prev !== undefined && now - prev < this.dedupeWindowMs) {
      return [];
    }

    this.recordSent(key, now);
    const payload = buildPayloadFromEvent(event, now);
    return this.dispatch(config, payload, 'all');
  }

  async sendTest(kind: 'ntfy' | 'web_push' | 'all' = 'all'): Promise<PushDispatchResult[]> {
    const config = this.options.getConfig();
    const payload: PushPayload = {
      title: 'AgenticDeck test alert',
      body: 'Push notifications are configured and working.',
      kind: 'test',
      priority: 3,
      tags: ['white_check_mark', 'bell'],
      tag: 'agenticdeck-test',
      url: '/',
      timestamp: this.now(),
    };
    return this.dispatch(config, payload, kind);
  }

  dispose(): void {
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // ignore unsubscribe errors on teardown
      }
    }
    this.lastSentAt.clear();
  }

  private recordSent(key: string, timestamp: number): void {
    this.lastSentAt.set(key, timestamp);
    if (this.lastSentAt.size <= MAX_DEDUPE_ENTRIES) return;
    // Prune expired entries first, then oldest if still above cap.
    const cutoff = timestamp - this.dedupeWindowMs;
    for (const [k, ts] of this.lastSentAt) {
      if (ts < cutoff) this.lastSentAt.delete(k);
    }
    if (this.lastSentAt.size > MAX_DEDUPE_ENTRIES) {
      const sorted = Array.from(this.lastSentAt.entries()).sort((a, b) => a[1] - b[1]);
      for (const [k] of sorted.slice(0, this.lastSentAt.size - MAX_DEDUPE_ENTRIES)) {
        this.lastSentAt.delete(k);
      }
    }
  }

  private async dispatch(
    config: PushNotificationsConfig,
    payload: PushPayload,
    target: 'ntfy' | 'web_push' | 'all',
  ): Promise<PushDispatchResult[]> {
    const tasks: Array<Promise<PushDispatchResult>> = [];

    if ((target === 'ntfy' || target === 'all') && config.ntfyUrl.trim().length > 0) {
      tasks.push(sendNtfyNotification(config, payload, this.fetchFn));
    }

    const shouldSendWebPush =
      target === 'web_push' || (target === 'all' && config.webPushEnabled);
    if (shouldSendWebPush) {
      const subscriptions = this.options.getSubscriptions();
      if (subscriptions.length > 0) {
        const vapidKeys = this.options.getVapidKeys();
        for (const sub of subscriptions) {
          tasks.push(sendWebPushNotification(sub, payload, vapidKeys, this.fetchFn));
        }
      }
    }

    if (tasks.length === 0) return [];
    const results = await Promise.all(tasks);

    if (this.options.removeSubscription) {
      for (const res of results) {
        if (res.channel === 'web_push' && res.expired) {
          try {
            this.options.removeSubscription(res.subscriptionId || res.endpoint || '');
          } catch (err) {
            this.options.onError?.(err);
          }
        }
      }
    }

    return results;
  }
}
