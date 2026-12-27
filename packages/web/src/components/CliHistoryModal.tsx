import React, { useEffect, useMemo, useState } from 'react';
import {
  Folder,
  History,
  Import,
  Loader2,
  RefreshCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  CliAuthProvider,
  ExternalCliSessionInfo,
  Session,
  Workspace,
} from '../types';

interface CliHistoryModalProps {
  activeWorkspaceId: string | null;
  onSessionImported: (session: Session, workspace: Workspace | null) => Promise<void>;
  onClose: () => void;
}

function formatRelativeTime(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export const CliHistoryModal: React.FC<CliHistoryModalProps> = ({
  activeWorkspaceId,
  onSessionImported,
  onClose,
}) => {
  const [sessions, setSessions] = useState<ExternalCliSessionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [providerFilter, setProviderFilter] = useState<'all' | CliAuthProvider>('all');
  const [manualProvider, setManualProvider] = useState<CliAuthProvider>('claude-code');
  const [manualId, setManualId] = useState('');
  const [error, setError] = useState('');

  const loadHistory = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.listCliHistory(60);
      setSessions(res.sessions);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadHistory();
  }, []);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return sessions.filter((s) => {
      if (providerFilter !== 'all' && s.provider !== providerFilter) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.externalId.toLowerCase().includes(q) ||
        (s.cwd ?? '').toLowerCase().includes(q)
      );
    });
  }, [sessions, filter, providerFilter]);

  const handleImport = async (item: ExternalCliSessionInfo) => {
    setImportingId(item.externalId);
    setError('');
    try {
      const res = await api.importCliHistorySession({
        provider: item.provider,
        externalId: item.externalId,
        title: item.title,
        workspaceId: activeWorkspaceId,
        cwd: item.cwd,
        previewMessages: item.previewMessages,
      });
      await onSessionImported(res.session, res.workspace);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingId(null);
    }
  };

  const handleManualResume = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualId.trim();
    if (!trimmed) return;
    setImportingId('manual');
    setError('');
    try {
      const res = await api.importCliHistorySession({
        provider: manualProvider,
        externalId: trimmed,
        workspaceId: activeWorkspaceId,
      });
      await onSessionImported(res.session, res.workspace);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingId(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <History size={16} />
            <h3>Import &amp; Resume CLI Chat History</h3>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn-icon"
              title="Refresh discovered CLI sessions"
              aria-label="Refresh discovered CLI sessions"
              disabled={loading}
              onClick={() => void loadHistory()}
            >
              <RefreshCw size={14} />
            </button>
            <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="modal-content cli-auth-body">
          {error && <div className="toast-banner error">{error}</div>}

          <div className="panel-block">
            <div className="panel-block-title">
              <span>Local CLI Sessions on This Machine</span>
              <span className="badge">{filtered.length} found</span>
            </div>
            <p className="field-help">
              Imports past <strong>Claude Code CLI</strong> (<code>~/.claude/projects</code>) and{' '}
              <strong>Antigravity CLI</strong> (<code>agy</code>) chats so you can pick up right where
              you left off inside <code>AgenticDeck</code>. Note: cloud-only browser chats stay on
              claude.ai / web unless pulled locally first (e.g. <code>claude --teleport</code>).
            </p>

            <div className="cli-history-toolbar">
              <div className="cli-search-wrap">
                <Search size={13} />
                <input
                  className="input-control"
                  placeholder="Filter by title, folder, or session ID..."
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </div>
              <div className="segmented" role="group" aria-label="Filter provider">
                <button
                  type="button"
                  className={providerFilter === 'all' ? 'active' : ''}
                  onClick={() => setProviderFilter('all')}
                >
                  All
                </button>
                <button
                  type="button"
                  className={providerFilter === 'claude-code' ? 'active' : ''}
                  onClick={() => setProviderFilter('claude-code')}
                >
                  Claude
                </button>
                <button
                  type="button"
                  className={providerFilter === 'antigravity' ? 'active' : ''}
                  onClick={() => setProviderFilter('antigravity')}
                >
                  Antigravity
                </button>
                <button
                  type="button"
                  className={providerFilter === 'codex' ? 'active' : ''}
                  onClick={() => setProviderFilter('codex')}
                >
                  Codex
                </button>
              </div>
            </div>

            {loading ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 4px', color: 'var(--text-muted)', fontSize: 12.5 }}>
                <Loader2 size={14} className="streaming-pulse" />
                Scanning local Claude Code, Antigravity and Codex session history...
              </div>
            ) : filtered.length === 0 ? (
              <p className="field-help" style={{ padding: '10px 2px' }}>
                No local CLI sessions matched. Start a Claude Code, Antigravity or Codex chat on this machine,
                or paste a session ID below.
              </p>
            ) : (
              <div className="cli-history-list">
                {filtered.map((item) => (
                  <div key={`${item.provider}:${item.externalId}`} className="cli-history-item">
                    <div className="cli-history-item-main">
                      <div className="cli-history-item-top">
                        <span
                          className={`session-backend-tag${{ 'claude-code': '', antigravity: ' agy', codex: ' cx' }[item.provider]}`}
                        >
                          {{ 'claude-code': 'CC', antigravity: 'AG', codex: 'CX' }[item.provider]}
                        </span>
                        <span className="cli-history-item-title">{item.title}</span>
                        <span className="cli-history-time">{formatRelativeTime(item.updatedAt)}</span>
                      </div>
                      <div className="cli-history-item-meta">
                        {item.cwd && (
                          <span title={item.cwd} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <Folder size={11} />
                            {item.cwd}
                          </span>
                        )}
                        {item.messageCount > 0 && <span>{item.messageCount} msgs</span>}
                        <span className="cli-history-id">{item.externalId.slice(0, 12)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '5px 10px', fontSize: 12, flexShrink: 0 }}
                      disabled={importingId !== null}
                      onClick={() => void handleImport(item)}
                    >
                      {importingId === item.externalId ? (
                        <Loader2 size={12} className="streaming-pulse" />
                      ) : (
                        <Import size={12} />
                      )}
                      Resume
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Resume by explicit Session / Conversation ID */}
          <form className="panel-block" onSubmit={handleManualResume}>
            <div className="panel-block-title">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Terminal size={13} />
                Resume by Session / Conversation ID
              </span>
            </div>
            <div className="cli-auth-code-row">
              <select
                className="select-control"
                style={{ width: 140, flexShrink: 0 }}
                value={manualProvider}
                onChange={(e) => setManualProvider(e.target.value as CliAuthProvider)}
              >
                <option value="claude-code">Claude Code</option>
                <option value="antigravity">Antigravity</option>
                <option value="codex">Codex</option>
              </select>
              <input
                className="input-control"
                placeholder="Paste a Claude session ID, or an Antigravity / Codex conversation ID..."
                value={manualId}
                onChange={(e) => setManualId(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={importingId !== null || !manualId.trim()}
              >
                Open
              </button>
            </div>
          </form>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
