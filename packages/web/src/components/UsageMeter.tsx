import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Gauge, RefreshCw } from 'lucide-react';
import { api } from '../api';
import type { SessionBackend, UsageResponse, UsageWindow } from '../types';
import { expireUsageWindows, formatReset, nextResetAt, sortUsageWindows } from '../utils/usage-windows';

interface UsageMeterProps {
  backend: SessionBackend;
  /** Selected Antigravity model, to highlight the quota group it draws from. */
  antigravityModel?: string | null;
  /** Bumped after each finished turn so the numbers refresh. */
  refreshKey: number;
}

function level(pct: number): 'ok' | 'warn' | 'danger' {
  return pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : 'ok';
}

function shortLabel(w: UsageWindow): string {
  return /5-hour|five/i.test(w.label) ? '5h' : /week|seven/i.test(w.label) ? 'Week' : w.label;
}

const Bar: React.FC<{ label: string; pct: number; hint?: string }> = ({ label, pct, hint }) => (
  <div className="usage-row">
    <div className="usage-row-head">
      <span>{label}</span>
      <span className={`usage-pct ${level(pct)}`}>{pct}% used</span>
    </div>
    <div className="usage-bar">
      <div className={`usage-bar-fill ${level(pct)}`} style={{ width: `${Math.min(100, Math.max(2, pct))}%` }} />
    </div>
    {hint && <div className="usage-hint">{hint}</div>}
  </div>
);

/**
 * Compact usage pill for the active backend (bottom-right of the composer), with a
 * popover showing every known plan quota: Claude and Codex plan limits and Antigravity quotas.
 */
export const UsageMeter: React.FC<UsageMeterProps> = ({ backend, antigravityModel, refreshKey }) => {
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  /** Bumped at each reset moment so windows past their reset time re-render as 0%. */
  const [now, setNow] = useState(() => Date.now());
  const wrapRef = useRef<HTMLDivElement>(null);

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      try {
        // `agy usage` spawns the CLI, so only ask for it when it's relevant
        const wantAgy = backend === 'antigravity' || open;
        setUsage(await api.getUsage({ antigravity: wantAgy, refresh }));
      } catch {
        // Daemon offline; keep the last numbers
      } finally {
        setLoading(false);
      }
    },
    [backend, open]
  );

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 120_000);
    return () => window.clearInterval(timer);
  }, [load, refreshKey]);

  // At the next reset moment: show that window as reset (0%) at once, then fetch fresh data once
  const rawWindows = [...(usage?.claude?.windows ?? []), ...(usage?.antigravity?.windows ?? []), ...(usage?.codex?.windows ?? [])];
  const nextReset = nextResetAt(rawWindows, now);
  useEffect(() => {
    if (nextReset === null) return;
    // setTimeout overflows past ~24.8 days; re-arm instead
    const delay = Math.min(Math.max(0, nextReset - Date.now()) + 500, 2_000_000_000);
    const timer = window.setTimeout(() => {
      const t = Date.now();
      setNow(t);
      if (t >= nextReset) void load();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [nextReset, now, load]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const agyGroup =
    antigravityModel && /^(claude|gpt)/i.test(antigravityModel) ? /claude|gpt/i : /gemini/i;
  const viewNow = Math.max(now, Date.now());
  const agyWindows = sortUsageWindows(expireUsageWindows(usage?.antigravity?.windows ?? [], viewNow));
  const agyRelevant = agyWindows.filter((w) => agyGroup.test(w.group));
  const claudeWindows = sortUsageWindows(expireUsageWindows(usage?.claude?.windows ?? [], viewNow));

  const codexWindows = sortUsageWindows(expireUsageWindows(usage?.codex?.windows ?? [], viewNow));

  let pill: React.ReactNode;
  let pillLevel: 'ok' | 'warn' | 'danger' = 'ok';
  if (backend === 'lmstudio') {
    pill = 'Quotas';
  } else {
    const windows = { 'claude-code': claudeWindows, antigravity: agyRelevant, codex: codexWindows }[backend];
    if (windows.length === 0) {
      pill = 'Usage —';
    } else {
      pill = windows.map((w) => `${shortLabel(w)} ${w.usedPercent}%`).join(' · ');
      pillLevel = level(Math.max(...windows.map((w) => w.usedPercent)));
    }
  }

  return (
    <div className="usage-meter" ref={wrapRef}>
      <button
        type="button"
        id="btn-usage-meter"
        className={`usage-pill ${pillLevel}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title="Plan usage & quotas"
      >
        <Gauge size={12} />
        <span className="usage-pill-label">{pill}</span>
      </button>

      {open && (
        <div className="usage-popover" role="dialog" aria-label="Usage">
          <div className="usage-popover-head">
            <span>Usage</span>
            <button
              type="button"
              className="btn-icon btn-icon-xs"
              title="Refresh"
              aria-label="Refresh usage"
              disabled={loading}
              onClick={() => void load(true)}
            >
              <RefreshCw size={12} className={loading ? 'streaming-pulse' : ''} />
            </button>
          </div>

          <div className="usage-section">
            <div className="usage-section-title">Claude Code plan</div>
            {claudeWindows.length > 0 ? (
              claudeWindows.map((w) => <Bar key={w.label} label={w.label} pct={w.usedPercent} hint={formatReset(w, viewNow)} />)
            ) : (
              <div className="usage-hint">Shows up after your next Claude Code reply.</div>
            )}
          </div>

          <div className="usage-section">
            <div className="usage-section-title">Codex plan</div>
            {codexWindows.length > 0 ? (
              codexWindows.map((w) => <Bar key={w.label} label={w.label} pct={w.usedPercent} hint={formatReset(w, viewNow)} />)
            ) : (
              <div className="usage-hint">Shows up after your next Codex reply.</div>
            )}
          </div>

          <div className="usage-section">
            <div className="usage-section-title">Antigravity quotas</div>
            {agyWindows.length > 0 ? (
              agyWindows.map((w) => (
                <Bar
                  key={`${w.group}-${w.label}`}
                  label={`${w.group} · ${w.label}`}
                  pct={w.usedPercent}
                  hint={formatReset(w, viewNow)}
                />
              ))
            ) : (
              <div className="usage-hint">
                {usage?.antigravityError ? `Unavailable: ${usage.antigravityError}` : loading ? 'Loading…' : 'Antigravity CLI not found.'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
