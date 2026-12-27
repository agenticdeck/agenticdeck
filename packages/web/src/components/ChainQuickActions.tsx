import React, { useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { api } from '../api';
import type { JobChain } from '../types';
import { canPauseChain, canResumeChain, runChainAction, type ChainAction } from '../utils/dashboard';

/** Pause / resume and the auto-resume and agent-fallback toggles of one job chain. */
export const ChainQuickActions: React.FC<{
  chain: JobChain;
  onChanged: (chain: JobChain) => void;
  children?: React.ReactNode;
}> = ({ chain, onChanged, children }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: ChainAction) => {
    setBusy(true);
    setError(null);
    try {
      onChanged((await runChainAction(api, chain, action)).chain);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="attention-actions">
        {children}
        {canPauseChain(chain) && (
          <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={() => void run({ type: 'pause' })}>
            <Pause size={12} /> Pause chain
          </button>
        )}
        {canResumeChain(chain) && (
          <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={() => void run({ type: 'resume' })}>
            <Play size={12} /> Resume chain
          </button>
        )}
        <label className="chain-check">
          <input
            type="checkbox"
            checked={chain.autoResume}
            disabled={busy}
            onChange={(e) => void run({ type: 'autoResume', on: e.target.checked })}
          />
          Auto-resume
        </label>
        <label className="chain-check" title="Allow other agents to pick up jobs if the current agent runs out of quota">
          <input
            type="checkbox"
            checked={chain.allowAgentFallback}
            disabled={busy}
            onChange={(e) => void run({ type: 'fallback', on: e.target.checked })}
          />
          Agent fallback
        </label>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
    </>
  );
};
