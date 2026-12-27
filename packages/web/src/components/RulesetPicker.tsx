import React from 'react';
import { AlertTriangle, Check, CheckCircle2, ChevronDown, RefreshCw, ScrollText, Sparkles, XCircle } from 'lucide-react';
import type { RulesetHealthReport, RulesetPreset } from '../types';
import type { RulesetSyncStatus } from '../utils/rulesets';
import { rulesetNeedsSync } from '../utils/topbar-more';

export interface RulesetMenuSectionProps {
  rulesets: RulesetPreset[];
  defaultRuleset: RulesetPreset;
  /** The repo's override id, or null when it uses the default. */
  overrideId: string | null;
  /** The ruleset this repo uses (override or default). */
  effective: RulesetPreset;
  /** null while unknown (still loading, or the folder can't be read). */
  status: RulesetSyncStatus | null;
  /** True when the effective ruleset uses the deterministic managed built-in engine. */
  managed?: boolean;
  /** Optional status description computed from the managed plan / health report. */
  statusText?: string;
  /** Real file/git health check for managed repos (absent for custom rulesets). */
  health?: RulesetHealthReport | null;
  expanded: boolean;
  onToggleExpanded: () => void;
  onPick: (rulesetId: string | null) => void;
  /** Opens the managed ruleset setup & diff preview dialog. */
  onSetup?: () => void;
  /** Optional one-time agent cleanup prompt when duplicated hand-written rules are found. */
  legacyCleanup?: { onClick: () => void };
  onSync: () => void;
  /** Opens the dialog that syncs several repos at once. */
  onSyncAll: () => void;
}

const STATUS_TEXT: Record<RulesetSyncStatus, string> = {
  synced: 'This repo is in sync with its ruleset.',
  outdated: 'The ruleset changed since this repo was last synced.',
  never: 'This repo has not been synced with a ruleset yet.',
};

/**
 * Ruleset row and inline picker inside the top-bar "more" menu: pick this repo's
 * ruleset override and trigger repo / all-repos rules sync.
 */
export const RulesetMenuSection: React.FC<RulesetMenuSectionProps> = ({
  rulesets,
  defaultRuleset,
  overrideId,
  effective,
  status,
  managed,
  statusText,
  health,
  expanded,
  onToggleExpanded,
  onPick,
  onSetup,
  legacyCleanup,
  onSync,
  onSyncAll,
}) => {
  const needsSync = rulesetNeedsSync(status);
  const displayStatus = statusText ?? (status ? STATUS_TEXT[status] : undefined);
  const hasFixableIssue = Boolean(
    managed && onSetup && health?.checks.some((c) => c.status !== 'pass' && c.fixable)
  );

  const option = (id: string | null, label: string) => {
    const selected = overrideId === id;
    return (
      <button
        key={id ?? '__default'}
        type="button"
        role="menuitemradio"
        aria-checked={selected}
        className={`ruleset-option${selected ? ' selected' : ''}`}
        onClick={() => onPick(id)}
      >
        <span className="ruleset-option-check" aria-hidden="true">
          {selected && <Check size={13} />}
        </span>
        <span>{label}</span>
      </button>
    );
  };

  return (
    <div className="more-menu-section">
      <button
        type="button"
        id="btn-topbar-ruleset"
        role="menuitem"
        className={`more-menu-row${expanded ? ' expanded' : ''}`}
        title={`Project ruleset: ${effective.name}${displayStatus ? ` — ${displayStatus}` : ''}`}
        aria-expanded={expanded}
        aria-controls="topbar-ruleset-subpanel"
        onClick={onToggleExpanded}
      >
        <ScrollText size={15} className="more-menu-icon" aria-hidden="true" />
        <span className="more-menu-label">Ruleset</span>
        <span className="more-menu-trailing">
          {needsSync && <span className="ruleset-dot" aria-label="Needs sync" />}
          <span className="more-menu-meta">{effective.name}</span>
          <ChevronDown
            size={13}
            className={`more-menu-chevron${expanded ? ' open' : ''}`}
            aria-hidden="true"
          />
        </span>
      </button>

      {expanded && (
        <div
          id="topbar-ruleset-subpanel"
          className="more-menu-subpanel"
          role="group"
          aria-label="Project ruleset"
        >
          <div className="ruleset-popover-title">Ruleset for this repo</div>
          {option(null, `Default (${defaultRuleset.name})`)}
          {rulesets.map((r) => option(r.id, r.name))}
          {status && (
            <div
              className={`ruleset-status ${
                managed && health?.status === 'warn' && status === 'synced' ? 'outdated' : status
              }`}
            >
              {displayStatus}
            </div>
          )}
          {managed && health && (
            <div className="ruleset-health-list compact" role="list" aria-label="Repo health checks">
              {health.checks.map((check) => (
                <div
                  key={check.id}
                  className={`ruleset-health-row ${check.status}`}
                  role="listitem"
                  title={check.detail}
                >
                  <span className={`ruleset-health-icon ${check.status}`} aria-label={check.status}>
                    {check.status === 'pass' ? (
                      <CheckCircle2 size={12} aria-hidden="true" />
                    ) : check.status === 'warn' ? (
                      <AlertTriangle size={12} aria-hidden="true" />
                    ) : (
                      <XCircle size={12} aria-hidden="true" />
                    )}
                  </span>
                  <div className="ruleset-health-body">
                    <span className="ruleset-health-label">{check.label}</span>
                    {check.status !== 'pass' && check.detail && (
                      <span className="ruleset-health-detail">{check.detail}</span>
                    )}
                  </div>
                  {check.status !== 'pass' && check.fixable && onSetup && (
                    <button
                      type="button"
                      data-closes-menu
                      className="ruleset-health-fix"
                      title={`Fix: ${check.detail}`}
                      onClick={onSetup}
                    >
                      Fix
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {managed && onSetup ? (
            <>
              <button
                type="button"
                data-closes-menu
                className="btn btn-secondary ruleset-sync-btn"
                title="Edit repo values, preview per-file diffs, choose how to handle locally edited blocks, and apply"
                onClick={onSetup}
              >
                <RefreshCw size={13} aria-hidden="true" />{' '}
                {hasFixableIssue ? 'Fix / update rules…' : 'Set up / update rules…'}
              </button>
              {legacyCleanup && (
                <button
                  type="button"
                  data-closes-menu
                  className="btn btn-secondary ruleset-sync-btn"
                  title="Insert a one-time prompt asking the agent to remove duplicated hand-written rules outside managed blocks"
                  onClick={legacyCleanup.onClick}
                >
                  <Sparkles size={13} aria-hidden="true" /> Clean up duplicated rules
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              data-closes-menu
              className="btn btn-secondary ruleset-sync-btn"
              title="Put a prompt in the composer that compares this repo's agent files with the ruleset and updates them after you approve"
              onClick={onSync}
            >
              <RefreshCw size={13} aria-hidden="true" /> Sync repo rules with “{effective.name}”
            </button>
          )}
          <button
            type="button"
            data-closes-menu
            className="btn btn-secondary ruleset-sync-btn"
            title="Check every repo and update managed repos directly (or start sync chats for custom rulesets)"
            onClick={onSyncAll}
          >
            <RefreshCw size={13} aria-hidden="true" /> Sync all repos…
          </button>
        </div>
      )}
    </div>
  );
};
