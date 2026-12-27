import React, { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { api } from '../api';
import type { AppSettings, Session, Workspace } from '../types';
import {
  applyManagedRulesetSync,
  loadRulesetSyncTargets,
  startRulesetSync,
  type RulesetSyncTarget,
} from '../utils/ruleset-sync-all';

interface RulesetSyncAllModalProps {
  workspaces: Workspace[];
  settings: AppSettings;
  /** The open chat: custom-ruleset sync chats copy its agent, model, effort and approval mode. */
  source: Session | null;
  onChatCreated: (session: Session) => void;
  onApplied?: () => void;
  onClose: () => void;
}

const STATUS_LABEL: Record<RulesetSyncTarget['status'], string> = {
  synced: 'In sync',
  outdated: 'Update ready',
  never: 'Not set up yet',
  edited: 'Local edits kept',
  busy: 'Turn running',
  conflict: 'Conflict — open repo setup',
  unreadable: "Can't read folder",
};

const AGENT_LABEL: Record<Session['backend'], string> = {
  lmstudio: 'the local model',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

/**
 * Top-bar Ruleset menu → "Sync all repos…":
 * - Managed built-in repos apply directly via the daemon engine (no chat started, local edits kept).
 * - Custom ruleset (or edited built-in) repos start a two-phase sync chat as before.
 */
export const RulesetSyncAllModal: React.FC<RulesetSyncAllModalProps> = ({
  workspaces,
  settings,
  source,
  onChatCreated,
  onApplied,
  onClose,
}) => {
  const [targets, setTargets] = useState<RulesetSyncTarget[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** Workspace id → result shown instead of its status. */
  const [results, setResults] = useState<Record<string, string>>({});
  const [done, setDone] = useState<Set<string>>(new Set());
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadRulesetSyncTargets(
      workspaces,
      settings,
      api.getProjectInstructions,
      api.planRulesetSync
    ).then((loaded) => {
      if (cancelled) return;
      setTargets(loaded);
      // Never-set-up folders may not be real projects, so the user ticks those.
      setPicked(new Set(loaded.filter((t) => t.status === 'outdated').map((t) => t.workspace.id)));
    });
    return () => {
      cancelled = true;
    };
    // Checked once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const pickedTargets = (targets ?? []).filter((t) => picked.has(t.workspace.id));
  const managedPicked = pickedTargets.filter((t) => t.mode === 'managed').length;
  const promptPicked = pickedTargets.filter((t) => t.mode === 'prompt').length;
  const hasPromptTargets = (targets ?? []).some((t) => t.mode === 'prompt');

  const buttonLabel = () => {
    if (starting) return 'Syncing…';
    if (managedPicked > 0 && promptPicked > 0) {
      return `Apply to ${managedPicked} repo${managedPicked === 1 ? '' : 's'} & start ${promptPicked} chat${promptPicked === 1 ? '' : 's'}`;
    }
    if (managedPicked > 0) {
      return `Apply to ${managedPicked} repo${managedPicked === 1 ? '' : 's'}`;
    }
    return `Start ${promptPicked} sync chat${promptPicked === 1 ? '' : 's'}`;
  };

  const start = async () => {
    setStarting(true);
    let appliedAnyManaged = false;
    for (const target of pickedTargets) {
      const id = target.workspace.id;
      let result = 'Chat started';
      let succeeded = false;
      try {
        if (target.mode === 'managed') {
          const outcome = await applyManagedRulesetSync(api, target);
          result = outcome.message;
          succeeded = outcome.ok;
          if (outcome.ok) appliedAnyManaged = true;
        } else {
          await startRulesetSync(api, target, source, onChatCreated);
          succeeded = true;
        }
      } catch (err) {
        result = `Failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      setResults((prev) => ({ ...prev, [id]: result }));
      if (succeeded) setDone((prev) => new Set([...prev, id]));
      setPicked((prev) => new Set([...prev].filter((p) => p !== id)));
    }
    if (appliedAnyManaged) onApplied?.();
    setStarting(false);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Sync all repos</h3>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-content">
          <p className="field-help">
            Managed built-in repos are updated directly without starting chats (locally edited blocks are always kept
            and running folders are skipped).
            {hasPromptTargets
              ? ` Custom ruleset repos start a sync chat with ${AGENT_LABEL[source?.backend ?? 'lmstudio']} and the open chat's settings (uses quota on cloud agents).`
              : ''}
          </p>
          {!targets && <p className="field-help">Checking repos…</p>}
          <div className="ruleset-sync-list">
            {targets?.map((target) => {
              const { workspace, ruleset, status, mode, plan } = target;
              const disabled =
                starting ||
                status === 'unreadable' ||
                status === 'busy' ||
                status === 'conflict' ||
                done.has(workspace.id);
              const dupHint =
                mode === 'managed' && plan?.legacyDuplicateRules.hasDuplicates ? ' · duplicate rules' : '';
              const modeHint = mode === 'prompt' ? ' · prompt chat' : '';
              return (
                <label key={workspace.id} className="ruleset-sync-row" title={workspace.path}>
                  <input
                    type="checkbox"
                    checked={picked.has(workspace.id)}
                    disabled={disabled}
                    onChange={() => toggle(workspace.id)}
                  />
                  <span>{workspace.displayName || workspace.repoFullName || workspace.name}</span>
                  <span className={`ruleset-status ${status}`}>
                    {results[workspace.id] ?? `${STATUS_LABEL[status]} · ${ruleset.name}${modeHint}${dupHint}`}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={starting || picked.size === 0}
            onClick={() => void start()}
          >
            <RefreshCw size={14} />
            {buttonLabel()}
          </button>
        </div>
      </div>
    </div>
  );
};
