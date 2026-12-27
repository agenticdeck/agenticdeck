import crypto from 'node:crypto';
import os from 'node:os';
import type { LocalCodeDatabase } from '../db/database.js';

/** A phone / browser paired for remote access. Only a hash of its token is stored. */
export interface RemoteDevice {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface RemoteAccessState {
  enabled: boolean;
  port: number;
  running: boolean;
  error?: string;
  urls: string[];
  devices: Array<Omit<RemoteDevice, 'tokenHash'>>;
  pairing: { code: string; expiresAt: number } | null;
}

export const REMOTE_COOKIE = 'lc_device';
export const DEFAULT_REMOTE_PORT = 4112;
const PAIRING_TTL_MS = 10 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
// No 0/O/1/I/L to keep codes easy to type on a phone
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join('='));
    } catch {
      // Anyone on the network can send a broken cookie: treat it as none
      return undefined;
    }
  }
  return undefined;
}

/**
 * Pairing + device tokens for the optional LAN listener (phone remote).
 * The local 127.0.0.1 listener never goes through this.
 */
export class RemoteAccess {
  private pairing: { code: string; expiresAt: number; failed: number } | null = null;
  private running = false;
  private lastError: string | undefined;
  private listener: { close: () => Promise<void> } | null = null;
  /** Set by start-server: opens the LAN listener on a port */
  listen: ((port: number) => Promise<{ close: () => Promise<void> }>) | null = null;
  /** Set by start-server: closes the open connections of a device that was just revoked */
  onRevoked: ((deviceId: string) => void) | null = null;

  constructor(private db: LocalCodeDatabase) {}

  private config(): { enabled: boolean; port: number } {
    return this.db.getMeta<{ enabled: boolean; port: number }>('remoteAccess') ?? { enabled: false, port: DEFAULT_REMOTE_PORT };
  }

  private devices(): RemoteDevice[] {
    return this.db.getMeta<RemoteDevice[]>('remoteDevices') ?? [];
  }

  private saveDevices(list: RemoteDevice[]): void {
    this.db.setMeta('remoteDevices', list);
  }

  state(): RemoteAccessState {
    const cfg = this.config();
    const pairing = this.pairing && this.pairing.expiresAt > Date.now() ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt } : null;
    return {
      enabled: cfg.enabled,
      port: cfg.port,
      running: this.running,
      error: this.lastError,
      urls: lanAddresses().map((ip) => `http://${ip}:${cfg.port}`),
      devices: this.devices().map(({ tokenHash: _t, ...d }) => d),
      pairing,
    };
  }

  /** Starts the LAN listener if remote access is enabled (called at daemon start). */
  async startIfEnabled(): Promise<void> {
    if (this.config().enabled) await this.start().catch(() => {});
  }

  async enable(port?: number): Promise<RemoteAccessState> {
    const cfg = this.config();
    const nextPort = port && port > 0 && port < 65536 ? Math.round(port) : cfg.port;
    this.db.setMeta('remoteAccess', { enabled: true, port: nextPort });
    await this.stop();
    await this.start();
    return this.state();
  }

  async disable(): Promise<RemoteAccessState> {
    this.db.setMeta('remoteAccess', { ...this.config(), enabled: false });
    this.pairing = null;
    await this.stop();
    return this.state();
  }

  private async start(): Promise<void> {
    if (!this.listen) throw new Error('Remote listener is not available.');
    try {
      this.listener = await this.listen(this.config().port);
      this.running = true;
      this.lastError = undefined;
    } catch (err) {
      this.running = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async stop(): Promise<void> {
    const l = this.listener;
    this.listener = null;
    this.running = false;
    if (l) await l.close().catch(() => {});
  }

  newPairingCode(): { code: string; expiresAt: number } {
    let code = '';
    for (const b of crypto.randomBytes(8)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    this.pairing = { code, expiresAt: Date.now() + PAIRING_TTL_MS, failed: 0 };
    return { code, expiresAt: this.pairing.expiresAt };
  }

  /** Exchanges a pairing code for a device token (single use). Throws on a wrong/expired code. */
  pair(code: string, deviceName: string): string {
    const p = this.pairing;
    if (!p || p.expiresAt < Date.now()) throw new Error('No active pairing code. Create a new one on the PC.');
    const given = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const ok = given.length === p.code.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(p.code));
    if (!ok) {
      p.failed++;
      if (p.failed >= MAX_FAILED_ATTEMPTS) this.pairing = null;
      throw new Error(p.failed >= MAX_FAILED_ATTEMPTS ? 'Too many wrong codes. Create a new one on the PC.' : 'Wrong code.');
    }
    this.pairing = null;
    const token = crypto.randomBytes(32).toString('hex');
    const device: RemoteDevice = {
      id: `dev_${crypto.randomUUID().slice(0, 8)}`,
      name: deviceName.trim().slice(0, 60) || 'Device',
      tokenHash: sha256(token),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.saveDevices([...this.devices(), device]);
    return token;
  }

  /** Returns the device for a token, updating its last-seen time (at most once a minute). */
  verify(token: string | undefined): RemoteDevice | null {
    if (!token) return null;
    const hash = sha256(token);
    const list = this.devices();
    const dev = list.find((d) => d.tokenHash.length === hash.length && crypto.timingSafeEqual(Buffer.from(d.tokenHash), Buffer.from(hash)));
    if (!dev) return null;
    if (Date.now() - dev.lastSeenAt > 60_000) {
      dev.lastSeenAt = Date.now();
      this.saveDevices(list);
    }
    return dev;
  }

  revoke(id: string): boolean {
    const list = this.devices();
    const next = list.filter((d) => d.id !== id);
    this.saveDevices(next);
    this.onRevoked?.(id);
    return next.length !== list.length;
  }
}

export function pairPageHtml(error?: string, code?: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair with AgenticDeck</title><style>
body{font-family:system-ui,sans-serif;background:#111318;color:#e8eaf0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#1c1f26;padding:28px;border-radius:14px;width:min(340px,88vw);display:flex;flex-direction:column;gap:12px}
h1{font-size:20px;margin:0}p{color:#9aa0ad;font-size:14px;margin:0}
input{font-size:22px;letter-spacing:4px;text-transform:uppercase;padding:10px;border-radius:8px;border:1px solid #333a46;background:#0f1115;color:#fff;text-align:center}
input.name{font-size:15px;letter-spacing:0;text-transform:none}
button{font-size:16px;padding:11px;border:0;border-radius:8px;background:#e8dcc8;color:#111;font-weight:600}
.err{color:#ef6b62}</style></head><body>
<form method="post" action="/pair"><h1>Pair with AgenticDeck</h1>
<p>Enter the code shown on your PC in Settings → Phone &amp; remote.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<input name="code" autocomplete="one-time-code" autocapitalize="characters" maxlength="12" required autofocus placeholder="CODE" value="${esc(code ?? '')}">
<input class="name" name="name" maxlength="60" placeholder="Device name (e.g. My Phone)">
<button type="submit">Pair this device</button></form></body></html>`;
}
