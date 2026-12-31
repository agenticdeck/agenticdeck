import React, { useState } from 'react';
import { Gauge } from 'lucide-react';
import { api } from '../api';
import type { Forecast, ForecastLimit, JobChain } from '../types';
import { PlanBadge } from './PlanBadge';
import { runChainAction } from '../utils/dashboard';
import { OUTSIDE_USAGE_NOTE, adjustedFinish, limitSentence, limitWarnings, warningActions } from '../utils/quota-forecast';

const ACTION_LABELS = { fallback: 'Enable fallback', autoResume: 'Enable auto-resume' };

const Warning: React.FC<{
  forecast: Forecast;
  limit: ForecastLimit;
  chain: JobChain | null;
  now: number;
  onChanged: (chain: JobChain) => void;
  children?: React.ReactNode;
}> = ({ forecast, limit, chain, now, onChanged, children }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enable = async (type: 'fallback' | 'autoResume') => {
    setBusy(true);
    setError(null);
    try {
      onChanged((await runChainAction(api, chain!, { type, on: true })).chain);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const details = [
    limit.chainTitle ? `${limit.chainTitle}.` : null,
    adjustedFinish(forecast, limit, now),
    limit.confidence === 'none' ? 'Little data.' : `${limit.confidence[0]!.toUpperCase()}${limit.confidence.slice(1)} confidence.`,
    limit.assumedReset ? 'Assumes a new window starts at the next use.' : null,
  ].filter(Boolean);
  const actions = warningActions(chain, limit);

  return (
    <li className="attention-card quota">
      <div className="attention-head">
        <span className="activity-state">
          <Gauge size={14} />
        </span>
        <span className="activity-main">
          <span className="attention-title">{limitSentence(limit, now)}</span>
          <PlanBadge link={chain?.planLink} workspaceId={chain?.workspaceId} />
          <span className="attention-detail">{details.join(' ')}</span>
        </span>
      </div>
      {(children || actions.length > 0) && (
        <div className="attention-actions">
          {children}
          {actions.map((a) => (
            <button key={a} type="button" className="btn-secondary dash-btn" disabled={busy} onClick={() => void enable(a)}>
              {ACTION_LABELS[a]}
            </button>
          ))}
        </div>
      )}
      {error && <div className="toast-banner error">{error}</div>}
    </li>
  );
};

/** Warning cards for the work predicted to reach a usage limit. */
export const QuotaWarnings: React.FC<{
  forecast: Forecast;
  jobChains: JobChain[];
  now: number;
  onChanged: (chain: JobChain) => void;
  /** Extra button of a card (Open chat). */
  extra?: (limit: ForecastLimit) => React.ReactNode;
}> = ({ forecast, jobChains, now, onChanged, extra }) => {
  const warnings = limitWarnings(forecast.quota?.limits ?? []);
  if (warnings.length === 0) return null;
  return (
    <section className="dash-section" aria-label="Quota warnings">
      <h4 className="dash-heading">Quota warnings</h4>
      <ul className="activity-list">
        {warnings.map((limit) => (
          <Warning
            key={`${limit.workId}-${limit.backend}-${limit.group}-${limit.label}-${limit.action}`}
            forecast={forecast}
            limit={limit}
            chain={jobChains.find((c) => c.id === limit.chainId) ?? null}
            now={now}
            onChanged={onChanged}
          >
            {extra?.(limit)}
          </Warning>
        ))}
      </ul>
      <span className="dash-card-hint">{OUTSIDE_USAGE_NOTE}</span>
    </section>
  );
};
