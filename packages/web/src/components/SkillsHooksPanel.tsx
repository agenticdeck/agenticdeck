import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, ShieldAlert, Webhook } from 'lucide-react';
import { api } from '../api';
import type { HooksStatus, SkillSummary } from '../types';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The folder's hooks file and its trust state; `reload` re-reads it (it can change at any time). */
function useHooks(workspaceId: string, sessionId?: string) {
  const [status, setStatus] = useState<HooksStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .getHooks(workspaceId, sessionId)
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [workspaceId, sessionId]);

  useEffect(() => {
    setStatus(null);
    setError(null);
    reload();
  }, [reload]);

  const setTrust = async (hash: string | null) => {
    setError(null);
    try {
      setStatus(await api.setHooksTrust(workspaceId, hash, sessionId));
    } catch (err) {
      setError(errorText(err));
      reload();
    }
  };

  return { status, error, reload, setTrust };
}

const HookList: React.FC<{ status: HooksStatus }> = ({ status }) => (
  <ul className="permission-rules-list">
    {status.hooks.map((h, i) => (
      <li key={i} className="permission-rule">
        <span className="badge">{h.event}</span>
        {h.event !== 'Stop' && <span className="permission-rule-kind">{h.matcher || '*'}</span>}
        <code className="permission-rule-pattern">{h.command}</code>
      </li>
    ))}
  </ul>
);

const TRUST_HELP =
  'Hooks are commands from this folder that run on your computer, without approval cards. Read them (and any script they call) before trusting. You are asked again when the file changes.';

/**
 * Shown above the composer of a local-model chat while the folder has hooks that are not
 * trusted yet. `refreshKey` changes when a turn starts or ends.
 */
export const HooksTrustBanner: React.FC<{ workspaceId: string; sessionId: string; refreshKey: unknown }> = ({
  workspaceId,
  sessionId,
  refreshKey,
}) => {
  const { status, error, reload, setTrust } = useHooks(workspaceId, sessionId);
  const [review, setReview] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    reload();
  }, [refreshKey, reload]);

  useEffect(() => {
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [reload]);

  if (!status?.exists || status.trusted || status.hooks.length === 0 || status.hash === dismissed) return null;

  return (
    <div className="panel-block" role="alert">
      <div className="panel-block-title">
        <span className="row-inline">
          <ShieldAlert size={13} /> This folder has hooks that are not trusted, so they don&apos;t run.
        </span>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
      {review && (
        <>
          <p className="field-help">{TRUST_HELP}</p>
          <div className="scroll-list-sm">
            <HookList status={status} />
          </div>
        </>
      )}
      <div className="row-gap-8">
        {review ? (
          <button type="button" className="btn btn-secondary" onClick={() => void setTrust(status.hash)}>
            Trust these hooks
          </button>
        ) : (
          <button type="button" className="btn btn-secondary" onClick={() => setReview(true)}>
            Review
          </button>
        )}
        <button type="button" className="btn btn-secondary" onClick={() => setDismissed(status.hash)}>
          Not now
        </button>
      </div>
    </div>
  );
};

/** Read-only list of the folder's skills and hooks, in ⚙ Chat settings. */
export const SkillsHooksPanel: React.FC<{ workspaceId: string; sessionId: string }> = ({ workspaceId, sessionId }) => {
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const { status, error, setTrust } = useHooks(workspaceId, sessionId);

  useEffect(() => {
    let cancelled = false;
    api
      .getSkills(workspaceId, sessionId)
      .then((r) => !cancelled && setSkills(r.skills))
      .catch(() => !cancelled && setSkills([]));
    return () => {
      cancelled = true;
    };
  }, [workspaceId, sessionId]);

  return (
    <>
      <div className="panel-block">
        <div className="panel-block-title">
          <span className="row-inline">
            <BookOpen size={13} /> Skills (local models)
          </span>
        </div>
        {skills && skills.length > 0 ? (
          <ul className="permission-rules-list">
            {skills.map((s) => (
              <li key={s.name} className="permission-rule" title={s.file}>
                <span className="permission-rule-kind">{s.name}</span>
                <span>{s.description}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="field-help">
            None in this folder. Skills are read from <code>.localcode/skills/*/SKILL.md</code> and{' '}
            <code>.claude/skills/*/SKILL.md</code>.
          </p>
        )}
      </div>

      <div className="panel-block">
        <div className="panel-block-title">
          <span className="row-inline">
            <Webhook size={13} /> Hooks (local models)
          </span>
        </div>
        {error && <div className="toast-banner error">{error}</div>}
        {status?.error && <div className="toast-banner error">.localcode/hooks.json: {status.error}</div>}
        {!status?.exists || status.hooks.length === 0 ? (
          <p className="field-help">
            No hooks in this folder. They are read from <code>.localcode/hooks.json</code> (PreToolUse, PostToolUse
            and Stop).
          </p>
        ) : (
          <>
            <HookList status={status} />
            <p className="field-help">{TRUST_HELP}</p>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void setTrust(status.trusted ? null : status.hash)}
            >
              {status.trusted ? 'Stop trusting these hooks' : 'Trust these hooks'}
            </button>
          </>
        )}
      </div>
    </>
  );
};
