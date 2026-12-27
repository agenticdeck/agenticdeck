import React, { useCallback, useEffect, useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { KeyRound, Smartphone, Trash2, Wifi } from 'lucide-react';
import { LearnMore } from './LearnMore';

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

  const refresh = useCallback(async () => {
    try {
      const s = await call<RemoteState>('/api/remote/status');
      setState(s);
      setPort((p) => p || String(s.port));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, 3000);
    return () => clearInterval(t);
  }, [refresh]);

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
            as Tailscale instead of opening the port to the internet. Changes here apply immediately.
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
    </div>
  );
};
