import React, { useEffect, useState } from 'react';
import { protectionText, type CredentialProtectionState } from '../utils/credential-protection';

async function call(init?: RequestInit): Promise<CredentialProtectionState> {
  const res = await fetch('/api/credentials/protection', { headers: { 'Content-Type': 'application/json' }, ...init });
  const body = (await res.json()) as CredentialProtectionState & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/** Settings → About: says how saved tokens are protected, and lets the data folder be made portable. */
export const CredentialProtectionPanel: React.FC = () => {
  const [state, setState] = useState<CredentialProtectionState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    call().then(setState, (err: Error) => setError(err.message));
  }, []);

  const setPortable = async (portable: boolean) => {
    setBusy(true);
    setError('');
    try {
      setState(await call({ method: 'PUT', body: JSON.stringify({ portable }) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const text = state && protectionText(state);
  return (
    <div className="panel-block" id="settings-credentials">
      <div className="panel-block-title">
        <span>Saved tokens</span>
        {text && <span className={`badge ${text.strong ? 'emerald' : ''}`}>{text.label}</span>}
      </div>
      {error && <p className="field-help native-note">{error}</p>}
      {text && <p className="field-help">{text.detail}</p>}
      {state && !state.locked && (state.keychainAvailable || state.protection === 'portable') && (
        <label className="field-help">
          <input
            type="checkbox"
            checked={state.protection === 'portable'}
            disabled={busy}
            onChange={(e) => void setPortable(e.target.checked)}
          />{' '}
          Portable data folder: keep the key in the folder, so the tokens also open on other computers (less safe)
        </label>
      )}
    </div>
  );
};
