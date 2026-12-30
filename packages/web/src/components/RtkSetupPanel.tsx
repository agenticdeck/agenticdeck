import React, { useCallback, useEffect, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { api } from '../api';
import type { RtkHookProvider, RtkStatus } from '../types';
import { LearnMore } from './LearnMore';

const RTK_HOOK_PROVIDERS: { id: RtkHookProvider; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

export interface RtkSetupPanelProps {
  /** Optional initial status (used by tests to render states synchronously). */
  initialStatus?: RtkStatus | null;
}

/** Settings → Agents: opt-in Apache-2.0 `rtk-oss` installer and per-CLI hook manager. */
export const RtkSetupPanel: React.FC<RtkSetupPanelProps> = ({ initialStatus = null }) => {
  const [status, setStatus] = useState<RtkStatus | null>(initialStatus);
  const [loading, setLoading] = useState(initialStatus === null);
  const [installing, setInstalling] = useState(false);
  const [busyProvider, setBusyProvider] = useState<RtkHookProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      setStatus(await api.getRtkStatus());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialStatus !== null) return;
    void refresh();
  }, [initialStatus, refresh]);

  const canInstallHere = status?.canInstallHere !== false;

  const handleInstall = async () => {
    setInstalling(true);
    setError(null);
    try {
      const res = await api.installRtk();
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  };

  const handleToggleHook = async (provider: RtkHookProvider, currentlyEnabled: boolean) => {
    setBusyProvider(provider);
    setError(null);
    try {
      const res = currentlyEnabled
        ? await api.disableRtkHook(provider)
        : await api.enableRtkHook(provider);
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProvider(null);
    }
  };

  return (
    <div className="panel-block" id="settings-rtk-setup">
      <div className="panel-block-title rtk-setup-header">
        <span>Shell output compression (rtk-oss)</span>
        <button
          type="button"
          className="btn btn-secondary rtk-setup-refresh"
          disabled={loading || installing}
          onClick={() => void refresh()}
          title="Refresh rtk-oss status"
        >
          <RefreshCw size={12} />
          Refresh
        </button>
      </div>
      <p className="field-help">
        Shell output compression for Cloud CLIs (<code>rtk-oss</code>, Apache-2.0, checksum-verified).{' '}
        <LearnMore>
          Optional download from <code>rtk-ai/rtk</code> releases, verified with SHA-256 before extraction.
          Only the Apache-2.0 <code>rtk-oss</code> binary is ever installed (never <code>rtk-proxy</code>).
          When enabled, AgenticDeck writes a managed hook or instruction block for supported CLIs so verbose
          shell output stays compact and saves tokens.
        </LearnMore>
      </p>

      {error && <div className="toast-banner error rtk-setup-banner">{error}</div>}

      {!status && loading && (
        <p className="field-hint">Checking rtk-oss status…</p>
      )}

      {status && !status.installed && (
        <div className="rtk-setup-install-row">
          <div className="rtk-setup-install-info">
            <span className="settings-account-name">Not installed</span>
            <span className="field-hint">
              {canInstallHere
                ? 'Install the checksum-verified Apache-2.0 binary into AgenticDeck’s tools folder.'
                : 'Install rtk-oss from the PC — remote devices are read-only here.'}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canInstallHere || installing}
            onClick={() => void handleInstall()}
          >
            <Download size={13} />
            {installing ? 'Installing…' : 'Install rtk-oss'}
          </button>
        </div>
      )}

      {status && status.installed && (
        <div className="rtk-setup-installed">
          <div className="rtk-setup-summary">
            <span className="status-dot ok" aria-hidden="true" />
            <span className="settings-account-name">
              rtk-oss{status.version ? ` v${status.version}` : ''}
            </span>
            <span className="field-hint">
              {status.license}
              {status.source ? ` · ${status.source === 'managed' ? 'managed' : 'on PATH'}` : ''}
            </span>
          </div>

          {!canInstallHere && (
            <p className="field-hint rtk-setup-remote-note">
              Hook changes are disabled on phone remote. Manage hooks from the PC.
            </p>
          )}

          <div className="settings-account-list">
            {RTK_HOOK_PROVIDERS.map(({ id, label }) => {
              const hook = status.hooks[id];
              const isBusy = busyProvider === id;
              return (
                <div key={id} className="settings-account-row">
                  <div className="settings-account-info">
                    <span
                      className={`status-dot ${!hook.supported ? 'muted' : hook.enabled ? 'ok' : 'idle'}`}
                      aria-hidden="true"
                    />
                    <div className="settings-account-text">
                      <span className="settings-account-name">{label}</span>
                      <span className="settings-account-state" title={hook.detail}>
                        {hook.supported ? (hook.enabled ? 'Enabled' : 'Disabled') : 'Not supported'}
                      </span>
                    </div>
                  </div>
                  {hook.supported ? (
                    <button
                      type="button"
                      className={`btn ${hook.enabled ? 'btn-secondary' : 'btn-primary'}`}
                      disabled={!canInstallHere || isBusy}
                      onClick={() => void handleToggleHook(id, hook.enabled)}
                    >
                      {isBusy ? 'Saving…' : hook.enabled ? 'Disable' : 'Enable'}
                    </button>
                  ) : (
                    <span className="rtk-setup-unsupported">Not supported</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
