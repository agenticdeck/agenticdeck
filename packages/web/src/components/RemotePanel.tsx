import React, { useCallback, useEffect, useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Bell, KeyRound, Send, Smartphone, Trash2, Wifi } from 'lucide-react';
import { LearnMore } from './LearnMore';
import { api } from '../api';
import type { PushNotificationsConfig } from '../types';
import {
  getCurrentWebPushSubscription,
  getWebPushSupport,
  subscribeThisDevice,
  unsubscribeThisDevice,
} from '../utils/web-push';

interface RemoteState {
  enabled: boolean;
  port: number;
  running: boolean;
  error?: string;
  urls: string[];
  devices: Array<{ id: string; name: string; createdAt: number; lastSeenAt: number }>;
  pairing: { code: string; expiresAt: number } | null;
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...init });
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok && body.error) throw new Error(body.error);
  return body;
}

function qrSvg(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
}

/** Settings → Phone & remote: open AgenticDeck from a phone on the same network, after pairing. */
export const RemotePanel: React.FC = () => {
  const [state, setState] = useState<RemoteState | null>(null);
  const [error, setError] = useState('');
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [urlIdx, setUrlIdx] = useState(0);
  const [now, setNow] = useState(Date.now());

  // Push alerts (PC localhost config)
  const [pushConfig, setPushConfig] = useState<PushNotificationsConfig | null>(null);
  const [pushSubCount, setPushSubCount] = useState(0);
  const [vapidPublicKey, setVapidPublicKey] = useState('');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNotice, setPushNotice] = useState('');
  const [pushError, setPushError] = useState('');
  const [deviceSubscribed, setDeviceSubscribed] = useState(false);
  const [deviceBusy, setDeviceBusy] = useState(false);
  const [deviceMessage, setDeviceMessage] = useState('');
  const [deviceError, setDeviceError] = useState('');
  const pushSupport = useMemo(() => getWebPushSupport(), []);

  const refresh = useCallback(async () => {
    try {
      const s = await call<RemoteState>('/api/remote/status');
      setState(s);
      setPort((p) => p || String(s.port));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshPush = useCallback(async () => {
    try {
      const res = await api.getPushConfig();
      setPushConfig(res.config);
      setPushSubCount(res.subscriptionCount);
      setVapidPublicKey(res.vapidPublicKey);
    } catch {
      // On paired remote phones, /api/remote/push/config is PC-only; fall back to public key endpoint.
      try {
        const keyRes = await api.getPushVapidPublicKey();
        setVapidPublicKey(keyRes.publicKey);
      } catch {
        // Ignore if push endpoints are unavailable.
      }
    }
    try {
      const existing = await getCurrentWebPushSubscription();
      setDeviceSubscribed(Boolean(existing));
    } catch {
      setDeviceSubscribed(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshPush();
    const t = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, 3000);
    return () => clearInterval(t);
  }, [refresh, refreshPush]);

  const savePushConfig = async () => {
    if (!pushConfig) return;
    setPushBusy(true);
    setPushError('');
    setPushNotice('');
    try {
      const res = await api.updatePushConfig(pushConfig);
      setPushConfig(res.config);
      setPushSubCount(res.subscriptionCount);
      setVapidPublicKey(res.vapidPublicKey);
      setPushNotice('Push alert settings saved.');
    } catch (err) {
      setPushError(err instanceof Error ? err.message : String(err));
    } finally {
      setPushBusy(false);
    }
  };

  const sendTestAlert = async () => {
    setPushBusy(true);
    setPushError('');
    setPushNotice('');
    try {
      const res = await api.sendPushTest();
      const okCount = res.results.filter((r) => r.ok).length;
      if (res.ok) {
        setPushNotice(`Test alert sent (${okCount}/${res.results.length} delivered).`);
      } else if (res.results.length === 0) {
        setPushError('No push channel is configured or subscribed yet.');
      } else {
        const firstErr = res.results.find((r) => !r.ok)?.error ?? 'Delivery failed.';
        setPushError(`Test alert failed (${okCount}/${res.results.length} delivered): ${firstErr}`);
      }
    } catch (err) {
      setPushError(err instanceof Error ? err.message : String(err));
    } finally {
      setPushBusy(false);
    }
  };

  const toggleDeviceSubscription = async () => {
    setDeviceBusy(true);
    setDeviceError('');
    setDeviceMessage('');
    try {
      if (deviceSubscribed) {
        const res = await unsubscribeThisDevice();
        setDeviceSubscribed(false);
        if (res) setPushSubCount(res.subscriptionCount);
        setDeviceMessage('This device is unsubscribed from Web Push alerts.');
      } else {
        let key = vapidPublicKey;
        if (!key) {
          const keyRes = await api.getPushVapidPublicKey();
          key = keyRes.publicKey;
          setVapidPublicKey(key);
        }
        const res = await subscribeThisDevice(key);
        setDeviceSubscribed(true);
        setPushSubCount(res.subscriptionCount);
        setDeviceMessage('This device is now subscribed to Web Push alerts.');
      }
    } catch (err) {
      setDeviceError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeviceBusy(false);
    }
  };

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
    void refresh();
  };

  const baseUrl = state?.urls[urlIdx] ?? state?.urls[0];
  const pairUrl = state?.pairing && baseUrl ? `${baseUrl}/pair?code=${state.pairing.code}` : null;
  const svg = useMemo(() => (pairUrl ? qrSvg(pairUrl) : ''), [pairUrl]);
  const secondsLeft = state?.pairing ? Math.max(0, Math.round((state.pairing.expiresAt - now) / 1000)) : 0;

  return (
    <div className="native-panel">
      {error && <div className="toast-banner error">{error}</div>}
      <div className="panel-block">
        <div className="panel-block-title">
          <span>
            <Wifi size={14} /> Phone remote
          </span>
          <span className={`badge ${state?.running ? 'emerald' : ''}`}>{state?.running ? 'on' : 'off'}</span>
        </div>
        <p className="field-help">
          Use AgenticDeck from a paired phone on your network while this PC does the work.{' '}
          <LearnMore>
            Only paired devices can connect. Traffic on your home Wi-Fi is not encrypted; away from home, use a VPN such
            as Tailscale instead of opening the port to the internet. On your phone, tap &ldquo;Add to Home Screen&rdquo;
            for a full-screen app. Putting this port behind Tailscale Serve (or another HTTPS reverse proxy) also
            unlocks phone voice dictation over HTTPS. Changes here apply immediately.
          </LearnMore>
        </p>
        <div className="prompt-preset-row">
          <input
            className="input-control input-remote-port"
            type="number"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            aria-label="Port"
            title="Port"
          />
          {state?.enabled ? (
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(() => call('/api/remote/disable', { method: 'POST' }))}>
              Turn off
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void run(() => call('/api/remote/enable', { method: 'POST', body: JSON.stringify({ port: Number(port) }) }))}
            >
              Turn on
            </button>
          )}
        </div>
        {state?.error && <p className="field-help native-note">{state.error}</p>}
        {state?.running && (
          <p className="field-help">
            Address on your network:{' '}
            {state.urls.length === 0 ? (
              'no network connection found'
            ) : (
              <select className="select-control" value={urlIdx} onChange={(e) => setUrlIdx(Number(e.target.value))}>
                {state.urls.map((u, i) => (
                  <option key={u} value={i}>
                    {u}
                  </option>
                ))}
              </select>
            )}
            <br />
            The first time, Windows may ask to allow AgenticDeck through the firewall: allow it for private networks.
          </p>
        )}
      </div>

      {state?.running && (
        <div className="panel-block">
          <div className="panel-block-title">
            <span>
              <KeyRound size={14} /> Pair a device
            </span>
          </div>
          {state.pairing && pairUrl ? (
            <div className="remote-pair">
              <div className="remote-qr" dangerouslySetInnerHTML={{ __html: svg }} />
              <div>
                <p className="field-help">Scan with your phone&apos;s camera, or open the address and type the code:</p>
                <div className="remote-code">{state.pairing.code}</div>
                <p className="field-help">
                  Expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')}. Works once.
                </p>
              </div>
            </div>
          ) : (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(() => call('/api/remote/pairing', { method: 'POST' }))}>
              <Smartphone size={13} /> Show pairing code
            </button>
          )}
        </div>
      )}

      <div className="panel-block">
        <div className="panel-block-title">
          <span>Paired devices ({state?.devices.length ?? 0})</span>
        </div>
        {(state?.devices ?? []).length === 0 ? (
          <p className="field-help">No devices yet.</p>
        ) : (
          state!.devices.map((d) => (
            <div key={d.id} className="native-model-row">
              <div className="native-model-info">
                <span className="native-model-name">{d.name}</span>
                <span className="native-model-meta">
                  Paired {new Date(d.createdAt).toLocaleDateString()} · last used {new Date(d.lastSeenAt).toLocaleString()}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                title="Revoke: this device must pair again"
                onClick={() => void run(() => call(`/api/remote/devices/${d.id}`, { method: 'DELETE' }))}
              >
                <Trash2 size={13} /> Revoke
              </button>
            </div>
          ))
        )}
      </div>

      {pushConfig && (
        <div className="panel-block">
          <div className="panel-block-title">
            <span>
              <Bell size={14} /> Push alerts
            </span>
            <span className={`badge ${pushConfig.enabled ? 'emerald' : ''}`}>
              {pushConfig.enabled ? 'on' : 'off'}
            </span>
          </div>
          <p className="field-help">
            Opt-in alerts via an optional <code>ntfy</code> topic and/or local Web Push ({pushSubCount}{' '}
            subscribed device{pushSubCount === 1 ? '' : 's'}). Configured on this PC only.
          </p>
          {pushError && <div className="toast-banner error">{pushError}</div>}
          {pushNotice && <div className="toast-banner">{pushNotice}</div>}

          <label className="field-help">
            <input
              type="checkbox"
              checked={pushConfig.enabled}
              onChange={(e) => setPushConfig({ ...pushConfig, enabled: e.target.checked })}
            />{' '}
            Enable push alerts
          </label>

          <div className="prompt-preset-row">
            <input
              className="input-control"
              type="url"
              placeholder="Optional ntfy URL/topic (e.g. https://ntfy.sh/my-topic)"
              value={pushConfig.ntfyUrl}
              onChange={(e) => setPushConfig({ ...pushConfig, ntfyUrl: e.target.value })}
              aria-label="ntfy URL or topic"
            />
          </div>
          <div className="prompt-preset-row">
            <input
              className="input-control"
              type="password"
              placeholder="Optional ntfy access token"
              value={pushConfig.ntfyToken ?? ''}
              onChange={(e) => setPushConfig({ ...pushConfig, ntfyToken: e.target.value })}
              aria-label="ntfy access token"
            />
          </div>

          <div className="field-help">Alert triggers:</div>
          <label className="field-help">
            <input
              type="checkbox"
              checked={pushConfig.onApproval}
              onChange={(e) => setPushConfig({ ...pushConfig, onApproval: e.target.checked })}
            />{' '}
            Tool approval waiting
          </label>
          <label className="field-help">
            <input
              type="checkbox"
              checked={pushConfig.onChainPause}
              onChange={(e) => setPushConfig({ ...pushConfig, onChainPause: e.target.checked })}
            />{' '}
            Job chain paused / conflict / verify failed
          </label>
          <label className="field-help">
            <input
              type="checkbox"
              checked={pushConfig.onTurnError}
              onChange={(e) => setPushConfig({ ...pushConfig, onTurnError: e.target.checked })}
            />{' '}
            Turn error
          </label>
          <label className="field-help">
            <input
              type="checkbox"
              checked={pushConfig.onPlanAlert !== false}
              onChange={(e) => setPushConfig({ ...pushConfig, onPlanAlert: e.target.checked })}
            />{' '}
            Plan needs you / finished
          </label>

          <div className="prompt-preset-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={pushBusy}
              onClick={() => void savePushConfig()}
            >
              Save
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={pushBusy}
              onClick={() => void sendTestAlert()}
            >
              <Send size={13} /> Send test alert
            </button>
          </div>
        </div>
      )}

      <div className="panel-block">
        <div className="panel-block-title">
          <span>This device (Web Push)</span>
          <span className={`badge ${deviceSubscribed ? 'emerald' : ''}`}>
            {deviceSubscribed ? 'subscribed' : 'not subscribed'}
          </span>
        </div>
        {!pushSupport.isSecureContext ? (
          <p className="field-help">
            Web Push requires HTTPS. Putting this port behind Tailscale Serve (or another HTTPS
            reverse proxy) unlocks Web Push alerts alongside phone voice dictation over HTTPS.
          </p>
        ) : !pushSupport.supported ? (
          <p className="field-help">{pushSupport.reason}</p>
        ) : (
          <>
            <p className="field-help">
              Permission: <strong>{pushSupport.permission}</strong>.{' '}
              {pushSupport.reason ? pushSupport.reason : 'Receive alerts directly in this browser.'}
            </p>
            {deviceError && <div className="toast-banner error">{deviceError}</div>}
            {deviceMessage && <div className="toast-banner">{deviceMessage}</div>}
            <button
              type="button"
              className={deviceSubscribed ? 'btn btn-secondary' : 'btn btn-primary'}
              disabled={deviceBusy || pushSupport.permission === 'denied'}
              onClick={() => void toggleDeviceSubscription()}
            >
              {deviceSubscribed ? 'Unsubscribe this device' : 'Subscribe this device'}
            </button>
          </>
        )}
      </div>
    </div>
  );
};
