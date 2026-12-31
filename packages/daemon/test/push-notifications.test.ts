import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUSH_CONFIG,
  PUSH_FETCH_TIMEOUT_MS,
  PushNotificationService,
  buildVapidAuthHeader,
  createVapidJwt,
  encryptWebPushPayload,
  generateVapidKeys,
  normalizePushConfig,
  sendNtfyNotification,
  sendWebPushNotification,
  validateNtfyUrl,
  type PushAlertEvent,
  type PushAlertSource,
  type PushNotificationsConfig,
  type WebPushSubscriptionRecord,
} from '../src/runtime/push-notifications.js';

function createSubscriberKeys(): {
  privateKey: Buffer;
  p256dh: string;
  auth: string;
} {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: auth.toString('base64url'),
  };
}

function decryptAes128GcmPayload(
  encrypted: Buffer,
  subscriberPrivateKey: Buffer,
  authBase64Url: string,
): Buffer {
  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  const idlen = encrypted.readUInt8(20);
  expect(rs).toBe(4096);
  expect(idlen).toBe(65);
  const asPublic = encrypted.subarray(21, 21 + idlen);
  const body = encrypted.subarray(21 + idlen);
  const ciphertext = body.subarray(0, body.length - 16);
  const tag = body.subarray(body.length - 16);

  const uaEcdh = crypto.createECDH('prime256v1');
  uaEcdh.setPrivateKey(subscriberPrivateKey);
  const uaPublic = uaEcdh.getPublicKey();
  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const authSecret = Buffer.from(authBase64Url, 'base64url');

  const hmac = (key: Buffer, data: Buffer) =>
    crypto.createHmac('sha256', key).update(data).digest();
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([0x01])])).subarray(0, 32);

  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([0x01])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([0x01])])).subarray(0, 12);

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  expect(padded[padded.length - 1]).toBe(0x02);
  return padded.subarray(0, padded.length - 1);
}

describe('normalizePushConfig', () => {
  it('returns disabled defaults for missing or invalid input', () => {
    expect(normalizePushConfig(null)).toEqual(DEFAULT_PUSH_CONFIG);
    expect(normalizePushConfig('bad')).toEqual(DEFAULT_PUSH_CONFIG);
    expect(normalizePushConfig([])).toEqual(DEFAULT_PUSH_CONFIG);
  });

  it('trims ntfy URL/token and preserves explicit event toggle booleans', () => {
    const cfg = normalizePushConfig({
      enabled: true,
      ntfyUrl: '  https://ntfy.sh/my-topic  ',
      ntfyToken: '  tk_secret  ',
      webPushEnabled: true,
      onApproval: false,
      onChainPause: true,
      onTurnError: false,
    });
    expect(cfg).toEqual({
      enabled: true,
      ntfyUrl: 'https://ntfy.sh/my-topic',
      ntfyToken: 'tk_secret',
      webPushEnabled: true,
      onApproval: false,
      onChainPause: true,
      onTurnError: false,
      onPlanAlert: true,
    });

    expect(normalizePushConfig({ onPlanAlert: false }).onPlanAlert).toBe(false);
  });

  it('omits empty ntfyToken', () => {
    const cfg = normalizePushConfig({ ntfyToken: '   ' });
    expect('ntfyToken' in cfg).toBe(false);
  });
});

describe('validateNtfyUrl', () => {
  it('accepts valid https and self-hosted http URLs with topics', () => {
    expect(validateNtfyUrl('https://ntfy.sh/my-topic')).toEqual({
      ok: true,
      url: 'https://ntfy.sh/my-topic',
    });
    expect(validateNtfyUrl('https://ntfy.sh/my-topic///')).toEqual({
      ok: true,
      url: 'https://ntfy.sh/my-topic',
    });
    expect(validateNtfyUrl('http://192.168.1.10:8080/alerts/agenticdeck')).toEqual({
      ok: true,
      url: 'http://192.168.1.10:8080/alerts/agenticdeck',
    });
  });

  it('rejects empty, malformed, non-http, or topicless URLs', () => {
    expect(validateNtfyUrl('').ok).toBe(false);
    expect(validateNtfyUrl('not-a-url').ok).toBe(false);
    expect(validateNtfyUrl('ftp://ntfy.sh/topic').ok).toBe(false);
    expect(validateNtfyUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateNtfyUrl('https://ntfy.sh').ok).toBe(false);
    expect(validateNtfyUrl('https://ntfy.sh/').ok).toBe(false);
    expect(validateNtfyUrl('https://ntfy.sh/my topic').ok).toBe(false);
    expect(validateNtfyUrl('https://ntfy.sh/foo\r\nbar').ok).toBe(false);
    expect(validateNtfyUrl('https://ntfy.sh/..').ok).toBe(false);
  });
});

describe('sendNtfyNotification', () => {
  it('POSTs title, body, priority, tags, optional Bearer token, and absolute Click URL', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('ok', { status: 200 }),
    );
    const res = await sendNtfyNotification(
      { ntfyUrl: 'https://ntfy.example/topic/', ntfyToken: 'tk_123' },
      {
        title: 'Approval\r\nneeded',
        body: 'Tool bash requires confirmation.',
        kind: 'approval',
        priority: 4,
        tags: ['warning', 'robot'],
        url: 'https://deck.ts.net/?session=s1',
      },
      fetchMock,
    );

    expect(res).toEqual({ channel: 'ntfy', ok: true, status: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://ntfy.example/topic');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('Tool bash requires confirmation.');
    const headers = init?.headers as Record<string, string>;
    expect(headers.Title).toBe('Approval needed');
    expect(headers.Priority).toBe('4');
    expect(headers.Tags).toBe('warning,robot');
    expect(headers.Authorization).toBe('Bearer tk_123');
    expect(headers.Click).toBe('https://deck.ts.net/?session=s1');
  });

  it('omits Click header for relative URLs and returns error on invalid URL without calling fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 200 }));

    const badRes = await sendNtfyNotification(
      { ntfyUrl: 'https://ntfy.sh/' },
      { title: 'Hi', body: 'World', kind: 'test' },
      fetchMock,
    );
    expect(badRes.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const relRes = await sendNtfyNotification(
      { ntfyUrl: 'https://ntfy.sh/topic' },
      { title: 'Hi', body: 'World', kind: 'test', url: '/?session=abc' },
      fetchMock,
    );
    expect(relRes.ok).toBe(true);
    const headers = fetchMock.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(headers.Click).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
  });

  it('catches HTTP failures, thrown network errors, and timeouts cleanly', async () => {
    const httpErrFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('denied', { status: 403 }));
    const r1 = await sendNtfyNotification(
      { ntfyUrl: 'https://ntfy.sh/topic' },
      { title: 'T', body: 'B', kind: 'test' },
      httpErrFetch,
    );
    expect(r1).toEqual({
      channel: 'ntfy',
      ok: false,
      status: 403,
      error: 'ntfy returned HTTP 403',
    });

    const throwFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('network down'));
    const r2 = await sendNtfyNotification(
      { ntfyUrl: 'https://ntfy.sh/topic' },
      { title: 'T', body: 'B', kind: 'test' },
      throwFetch,
    );
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain('network down');

    vi.useFakeTimers();
    try {
      const hangFetch = vi.fn<typeof fetch>((_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('request aborted'));
          });
        });
      });
      const promise = sendNtfyNotification(
        { ntfyUrl: 'https://ntfy.sh/topic' },
        { title: 'T', body: 'B', kind: 'test' },
        hangFetch,
      );
      await vi.advanceTimersByTimeAsync(PUSH_FETCH_TIMEOUT_MS + 10);
      const r3 = await promise;
      expect(r3.ok).toBe(false);
      expect(r3.error).toContain('aborted');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('VAPID Web Push crypto & dispatch', () => {
  it('generates valid P-256 VAPID keys and signs verifiable ES256 JWTs', () => {
    const keys = generateVapidKeys('mailto:test@agenticdeck.local');
    const pubRaw = Buffer.from(keys.publicKey, 'base64url');
    const privRaw = Buffer.from(keys.privateKey, 'base64url');
    expect(pubRaw.length).toBe(65);
    expect(pubRaw[0]).toBe(0x04);
    expect(privRaw.length).toBe(32);

    const exp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = createVapidJwt('https://fcm.googleapis.com', keys.subject, keys, exp);
    const parts = jwt.split('.');
    expect(parts.length).toBe(3);

    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(payload).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp,
      sub: 'mailto:test@agenticdeck.local',
    });

    const verifyKey = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pubRaw.subarray(1, 33).toString('base64url'),
        y: pubRaw.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: verifyKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2]!, 'base64url'),
    );
    expect(verified).toBe(true);

    const authHeader = buildVapidAuthHeader('https://fcm.googleapis.com/fcm/send/abc', keys, exp);
    expect(authHeader).toMatch(new RegExp(`^vapid t=[^,]+, k=${keys.publicKey}$`));
    const headerToken = authHeader.slice('vapid t='.length, authHeader.indexOf(', k='));
    const headerParts = headerToken.split('.');
    expect(headerParts.slice(0, 2)).toEqual(parts.slice(0, 2));
    expect(
      crypto.verify(
        'sha256',
        Buffer.from(`${headerParts[0]}.${headerParts[1]}`, 'utf8'),
        { key: verifyKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(headerParts[2]!, 'base64url'),
      ),
    ).toBe(true);
  });

  it('encrypts payloads per RFC 8291 aes128gcm so the subscriber can decrypt them', () => {
    const subscriber = createSubscriberKeys();
    const message = JSON.stringify({ title: 'Chain paused', body: 'Merge conflict in app.ts' });

    const encrypted = encryptWebPushPayload(message, {
      p256dh: subscriber.p256dh,
      auth: subscriber.auth,
    });
    const decrypted = decryptAes128GcmPayload(encrypted, subscriber.privateKey, subscriber.auth);
    expect(decrypted.toString('utf8')).toBe(message);
  });

  it('dispatches Web Push with aes128gcm + VAPID headers and marks 404/410 as expired', async () => {
    const vapid = generateVapidKeys();
    const subKeys = createSubscriberKeys();
    const sub: WebPushSubscriptionRecord = {
      id: 'sub-1',
      endpoint: 'https://push.example.com/send/abc',
      keys: { p256dh: subKeys.p256dh, auth: subKeys.auth },
      createdAt: 1000,
    };

    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 201 }));
    const okRes = await sendWebPushNotification(
      sub,
      {
        title: 'Approval needed',
        body: 'Confirm edit',
        kind: 'approval',
        priority: 4,
        sessionId: 'sess-1',
        url: '/?session=sess-1',
      },
      vapid,
      okFetch,
    );

    expect(okRes).toEqual({
      channel: 'web_push',
      ok: true,
      status: 201,
      endpoint: sub.endpoint,
      subscriptionId: sub.id,
    });

    const [url, init] = okFetch.mock.calls[0]!;
    expect(url).toBe(sub.endpoint);
    const headers = init?.headers as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers['Content-Type']).toBe('application/octet-stream');
    expect(headers.Urgency).toBe('high');
    expect(headers.Authorization).toMatch(/^vapid t=[^,]+, k=/);

    const decrypted = decryptAes128GcmPayload(
      Buffer.from(init?.body as Uint8Array),
      subKeys.privateKey,
      subKeys.auth,
    );
    expect(JSON.parse(decrypted.toString('utf8'))).toMatchObject({
      title: 'Approval needed',
      body: 'Confirm edit',
      kind: 'approval',
      sessionId: 'sess-1',
      url: '/?session=sess-1',
    });

    for (const status of [404, 410]) {
      const expiredFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status }));
      const expRes = await sendWebPushNotification(
        sub,
        { title: 'T', body: 'B', kind: 'test' },
        vapid,
        expiredFetch,
      );
      expect(expRes.ok).toBe(false);
      expect(expRes.expired).toBe(true);
      expect(expRes.status).toBe(status);
    }
  });
});

describe('PushNotificationService', () => {
  function setup(configOverrides: Partial<PushNotificationsConfig> = {}) {
    let now = 10_000;
    const vapid = generateVapidKeys();
    const subKeys = createSubscriberKeys();
    const subs: WebPushSubscriptionRecord[] = [
      {
        id: 'sub-alive',
        endpoint: 'https://push.example/alive',
        keys: { p256dh: subKeys.p256dh, auth: subKeys.auth },
        createdAt: 1,
      },
      {
        id: 'sub-gone',
        endpoint: 'https://push.example/gone',
        keys: { p256dh: subKeys.p256dh, auth: subKeys.auth },
        createdAt: 2,
      },
    ];
    const removed: string[] = [];
    const config: PushNotificationsConfig = {
      ...DEFAULT_PUSH_CONFIG,
      enabled: true,
      ntfyUrl: 'https://ntfy.example/agenticdeck',
      webPushEnabled: true,
      ...configOverrides,
    };

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('/gone')) return new Response('', { status: 410 });
      return new Response('', { status: 201 });
    });

    const service = new PushNotificationService({
      getConfig: () => config,
      getSubscriptions: () => subs,
      removeSubscription: (id) => {
        removed.push(id);
        const idx = subs.findIndex((s) => s.id === id || s.endpoint === id);
        if (idx >= 0) subs.splice(idx, 1);
      },
      getVapidKeys: () => vapid,
      fetchFn: fetchMock,
      now: () => now,
      dedupeWindowMs: 30_000,
    });

    return {
      service,
      config,
      subs,
      removed,
      fetchMock,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('filters events according to master switch and per-event toggles', async () => {
    const { service, config, fetchMock } = setup({
      enabled: false,
      onApproval: true,
      onChainPause: false,
      onTurnError: false,
    });

    expect(await service.handleEvent({ kind: 'approval', sessionId: 's1' })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    config.enabled = true;
    expect(await service.handleEvent({ kind: 'chain_pause', chainId: 'c1', reason: 'paused' })).toEqual([]);
    expect(await service.handleEvent({ kind: 'turn_error', sessionId: 's1' })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    const results = await service.handleEvent({ kind: 'approval', sessionId: 's1' });
    expect(results.length).toBe(3); // 1 ntfy + 2 web push
  });

  it('deduplicates repeated alerts within the window and prunes 410 subscriptions', async () => {
    const { service, removed, fetchMock, advance } = setup();

    const first = await service.handleEvent({
      kind: 'chain_pause',
      chainId: 'chain-1',
      reason: 'merge_conflict',
      sessionId: 's1',
    });
    expect(first.length).toBe(3);
    expect(removed).toEqual(['sub-gone']);

    // Repeated identical alert within 30s is suppressed.
    const dup = await service.handleEvent({
      kind: 'chain_pause',
      chainId: 'chain-1',
      reason: 'merge_conflict',
      sessionId: 's1',
    });
    expect(dup).toEqual([]);

    // Different reason for same chain is allowed.
    const otherReason = await service.handleEvent({
      kind: 'chain_pause',
      chainId: 'chain-1',
      reason: 'verify_failed',
      sessionId: 's1',
    });
    expect(otherReason.length).toBe(2); // 1 ntfy + 1 remaining alive web push

    // After dedupe window expires, the original event fires again.
    advance(30_001);
    const afterWindow = await service.handleEvent({
      kind: 'chain_pause',
      chainId: 'chain-1',
      reason: 'merge_conflict',
      sessionId: 's1',
    });
    expect(afterWindow.length).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(7); // 3 + 2 + 2
  });

  it('sends test alerts bypassing dedupe/toggles and detaches cleanly on dispose', async () => {
    const { service, config, fetchMock } = setup({
      enabled: false,
      onApproval: false,
      webPushEnabled: false,
    });

    const ntfyOnly = await service.sendTest('ntfy');
    expect(ntfyOnly).toHaveLength(1);
    expect(ntfyOnly[0]?.channel).toBe('ntfy');

    const ntfyAgain = await service.sendTest('ntfy');
    expect(ntfyAgain).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const listeners = new Set<(event: PushAlertEvent) => void>();
    const source: PushAlertSource = {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    config.enabled = true;
    config.onApproval = true;
    service.attach(source);
    expect(listeners.size).toBe(1);

    service.dispose();
    expect(listeners.size).toBe(0);
  });

  it('dispatches plan_needs_you and plan_finished alerts with expected priority, tags, dedupe, and onPlanAlert toggle', async () => {
    const { service, config, fetchMock, advance } = setup({
      webPushEnabled: false,
      onPlanAlert: false,
    });

    // Disabled when onPlanAlert is false
    expect(
      await service.handleEvent({
        kind: 'plan_needs_you',
        workspaceId: 'ws_1',
        slug: 'offline-mode',
        reason: 'phase_wait',
        planTitle: 'Offline mode',
        phaseId: 'P1',
      }),
    ).toEqual([]);
    expect(
      await service.handleEvent({
        kind: 'plan_finished',
        workspaceId: 'ws_1',
        slug: 'offline-mode',
        planTitle: 'Offline mode',
      }),
    ).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    // Enable plan alerts
    config.onPlanAlert = true;
    const needsRes = await service.handleEvent({
      kind: 'plan_needs_you',
      workspaceId: 'ws_1',
      slug: 'offline-mode',
      reason: 'phase_wait',
      planTitle: 'Offline mode',
      phaseId: 'P1',
      body: 'P1 finished; confirm before P2.',
    });
    expect(needsRes).toHaveLength(1);
    expect(needsRes[0]?.ok).toBe(true);
    const needsHeaders = fetchMock.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(needsHeaders.Priority).toBe('4');
    expect(needsHeaders.Tags).toBe('warning,memo');
    expect(needsHeaders.Title).toContain('Offline mode');

    // Duplicate within dedupe window is suppressed
    expect(
      await service.handleEvent({
        kind: 'plan_needs_you',
        workspaceId: 'ws_1',
        slug: 'offline-mode',
        reason: 'phase_wait',
        phaseId: 'P1',
      }),
    ).toEqual([]);

    // Different reason for the same plan is NOT suppressed
    const diffReason = await service.handleEvent({
      kind: 'plan_needs_you',
      workspaceId: 'ws_1',
      slug: 'offline-mode',
      reason: 'merge_failed',
      phaseId: 'P1',
    });
    expect(diffReason).toHaveLength(1);

    // plan_finished has priority 3 and white_check_mark,memo tags
    const finRes = await service.handleEvent({
      kind: 'plan_finished',
      workspaceId: 'ws_1',
      slug: 'offline-mode',
      planTitle: 'Offline mode',
    });
    expect(finRes).toHaveLength(1);
    const finHeaders = fetchMock.mock.calls[2]![1]?.headers as Record<string, string>;
    expect(finHeaders.Priority).toBe('3');
    expect(finHeaders.Tags).toBe('white_check_mark,memo');
    expect(finHeaders.Title).toContain('Offline mode');

    // Duplicate plan_finished within window is suppressed
    expect(
      await service.handleEvent({
        kind: 'plan_finished',
        workspaceId: 'ws_1',
        slug: 'offline-mode',
      }),
    ).toEqual([]);

    // Allowed again after dedupe window expires
    advance(30_001);
    expect(
      await service.handleEvent({
        kind: 'plan_finished',
        workspaceId: 'ws_1',
        slug: 'offline-mode',
      }),
    ).toHaveLength(1);
  });
});
