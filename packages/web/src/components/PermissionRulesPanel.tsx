import React, { useEffect, useState } from 'react';
import { Loader2, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../api';
import { permissionRulesAgentsText, type CodexTransport } from '../utils/codex-transport';
import type { PermissionRule, PermissionRuleKind } from '../types';

/**
 * Per-folder allow / deny rules on top of the approval modes. Saved right away (not with the
 * modal's Save button), shared by every chat in the folder.
 */
export const PermissionRulesPanel: React.FC<{ workspaceId: string; codexTransport: CodexTransport }> = ({
  workspaceId,
  codexTransport,
}) => {
  const [rules, setRules] = useState<PermissionRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<PermissionRuleKind>('command');
  const [action, setAction] = useState<'allow' | 'deny'>('allow');
  const [pattern, setPattern] = useState('');

  useEffect(() => {
    let cancelled = false;
    api
      .getPermissionRules(workspaceId)
      .then((r) => !cancelled && setRules(r.rules))
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const save = async (next: PermissionRule[]) => {
    setError(null);
    try {
      const res = await api.setPermissionRules(workspaceId, next);
      setRules(res.rules);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const add = () => {
    const p = pattern.trim();
    if (!p || !rules) return;
    void save([...rules, { id: '', kind, action, pattern: p, createdAt: Date.now() }]);
    setPattern('');
  };

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span className="row-inline">
          <ShieldCheck size={13} /> Permission rules (shared by every chat in this folder)
        </span>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
      {rules === null ? (
        <div className="setup-running-row">
          <Loader2 size={14} className="streaming-pulse" /> Loading…
        </div>
      ) : (
        <>
          {rules.length === 0 ? (
            <p className="field-help">No rules yet. &quot;Approve &amp; Always Allow&quot; on an approval card adds one.</p>
          ) : (
            <ul className="permission-rules-list">
              {rules.map((r) => (
                <li key={r.id} className="permission-rule">
                  <span className={`badge ${r.action === 'deny' ? 'coral' : 'emerald'}`}>{r.action}</span>
                  <span className="permission-rule-kind">{r.kind}</span>
                  <code className="permission-rule-pattern">{r.pattern}</code>
                  <button
                    type="button"
                    className="btn-icon btn-icon-sm"
                    title="Remove rule"
                    aria-label="Remove rule"
                    onClick={() => void save(rules.filter((x) => x.id !== r.id))}
                  >
                    <Trash2 size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="permission-rule-add">
            <select
              className="select-control"
              aria-label="Rule action"
              value={action}
              onChange={(e) => setAction(e.target.value as 'allow' | 'deny')}
            >
              <option value="allow">Allow</option>
              <option value="deny">Deny</option>
            </select>
            <select
              className="select-control"
              aria-label="Rule kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as PermissionRuleKind)}
            >
              <option value="command">Command</option>
              <option value="path">Path</option>
            </select>
            <input
              className="input-control"
              placeholder={kind === 'command' ? 'pnpm test*' : 'src/** or secrets/'}
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  add();
                }
              }}
            />
            <button type="button" className="btn btn-secondary" disabled={!pattern.trim()} onClick={add}>
              Add
            </button>
          </div>
          <p className="field-help">
            Deny wins over allow and blocks the action in every mode. Allow skips the approval card when every
            command / path of the action matches. Commands: <code>*</code> matches any text. Paths are relative to
            the folder: <code>*</code> stays in one folder, <code>**</code> crosses folders, a plain folder name
            covers everything inside it. {permissionRulesAgentsText(codexTransport)}
          </p>
        </>
      )}
    </div>
  );
};
