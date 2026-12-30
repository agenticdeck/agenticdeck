import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  CornerDownLeft,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import { CODEX_TRANSPORT_HELP, codexModeLabel, type CodexTransport } from '../utils/codex-transport';
import { CliInstallPanel } from './CliInstallPanel';
import type {
  AntigravityCliStatus,
  ApprovalMode,
  ClaudeCliStatus,
  CliAuthProvider,
  CliLoginSessionState,
} from '../types';

interface ProviderAuthModalProps {
  provider: CliAuthProvider;
  status: ClaudeCliStatus | AntigravityCliStatus;
  approvalMode?: ApprovalMode;
  onApprovalModeChange?: (mode: ApprovalMode) => Promise<void>;
  codexTransport: CodexTransport;
  onCodexTransportChange: (transport: CodexTransport) => Promise<void>;
  onStatusChanged: () => Promise<void>;
  onClose: () => void;
}

const PROVIDER_META: Record<CliAuthProvider, { name: string; cliName: string }> = {
  'claude-code': { name: 'Claude Code CLI', cliName: 'claude' },
  codex: { name: 'Codex CLI', cliName: 'codex' },
  antigravity: { name: 'Antigravity CLI', cliName: 'agy' },
};

export const ProviderAuthModal: React.FC<ProviderAuthModalProps> = ({
  provider,
  status,
  approvalMode,
  onApprovalModeChange,
  codexTransport,
  onCodexTransportChange,
  onStatusChanged,
  onClose,
}) => {
  const meta = PROVIDER_META[provider];
  const [login, setLogin] = useState<CliLoginSessionState>({
    provider,
    status: 'idle',
    authUrl: null,
    needsCodeInput: false,
    output: '',
    error: null,
  });
  const [codeInput, setCodeInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [submittingCode, setSubmittingCode] = useState(false);
  const [actionMsg, setActionMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showReauthOptions, setShowReauthOptions] = useState(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const prevStatusRef = useRef<CliLoginSessionState['status']>('idle');

  const changeCodexTransport = async (value: CodexTransport) => {
    try {
      await onCodexTransportChange(value);
    } catch (err) {
      setActionMsg({ kind: 'error', text: (err as Error).message });
    }
  };

  // Initial sync with daemon
  useEffect(() => {
    let active = true;
    void api
      .getProviderLoginStatus(provider, true)
      .then((res) => {
        if (!active) return;
        setLogin(res.login);
        prevStatusRef.current = res.login.status;
        if (res.cli) {
          void onStatusChanged();
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [provider, onStatusChanged]);

  // Poll daemon while interactive login child is running
  useEffect(() => {
    if (login.status !== 'running') return;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.getProviderLoginStatus(provider);
        setLogin(res.login);
        if (prevStatusRef.current === 'running' && res.login.status !== 'running') {
          prevStatusRef.current = res.login.status;
          if (res.login.status === 'success') {
            setActionMsg({
              kind: 'success',
              text: `Signed in to ${meta.name}! You can close this dialog and start chatting.`,
            });
            setShowReauthOptions(false);
            await onStatusChanged();
          } else if (res.login.status === 'error') {
            setActionMsg({
              kind: 'error',
              text: res.login.error || 'Sign-in did not complete. Please try again.',
            });
            await onStatusChanged();
          }
        }
      } catch {
        // Ignore transient poll error
      }
    }, 1100);
    return () => window.clearInterval(timer);
  }, [login.status, meta.name, onStatusChanged, provider]);

  // Keep live CLI log scrolled to bottom
  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [login.output]);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // Ignore clipboard denial
    }
  };

  const handleStartLogin = async (opts?: { noBrowser?: boolean; console?: boolean }) => {
    setBusy(true);
    setActionMsg(null);
    setCodeInput('');
    try {
      const res = await api.startProviderLogin(provider, opts);
      setLogin(res.login);
      prevStatusRef.current = res.login.status;
      if (res.login.status === 'error' && res.login.error) {
        setActionMsg({ kind: 'error', text: res.login.error });
      }
    } catch (err) {
      setActionMsg({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitCode = async (sendEmptyEnter = false) => {
    const value = sendEmptyEnter ? '' : codeInput.trim();
    if (!sendEmptyEnter && !value) return;
    setSubmittingCode(true);
    setActionMsg(null);
    try {
      const res = await api.submitProviderLoginCode(provider, value);
      setLogin(res.login);
      if (!sendEmptyEnter) setCodeInput('');
    } catch (err) {
      setActionMsg({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSubmittingCode(false);
    }
  };

  const handleCancel = async () => {
    setBusy(true);
    try {
      const res = await api.cancelProviderLogin(provider);
      setLogin(res.login);
      prevStatusRef.current = res.login.status;
      setActionMsg(null);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await api.logoutProvider(provider);
      setLogin({
        provider,
        status: 'idle',
        authUrl: null,
        needsCodeInput: false,
        output: '',
        error: null,
      });
      await onStatusChanged();
      setActionMsg({
        kind: res.ok ? 'success' : 'error',
        text: res.ok ? `Signed out of ${meta.name}.` : res.output || 'Sign out failed.',
      });
    } catch (err) {
      setActionMsg({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshStatus = async () => {
    setBusy(true);
    try {
      await onStatusChanged();
    } finally {
      setBusy(false);
    }
  };

  const isSignedIn = status.available && status.authenticated === true;
  const isRunning = login.status === 'running';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <KeyRound size={16} />
            <h3>{meta.name} Sign-In</h3>
            {!status.available ? (
              <span className="badge coral">Not installed</span>
            ) : isSignedIn ? (
              <span className="badge emerald">Signed in</span>
            ) : status.authenticated === false ? (
              <span className="badge amber">Not signed in</span>
            ) : (
              <span className="badge">Detected</span>
            )}
          </div>
          <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>

        <div className="modal-content cli-auth-body">
          {actionMsg && (
            <div className={`toast-banner ${actionMsg.kind}`}>
              <span>{actionMsg.text}</span>
              <button type="button" onClick={() => setActionMsg(null)}>
                Dismiss
              </button>
            </div>
          )}

          {/* CLI Info Bar */}
          <div className="panel-block">
            <div className="panel-block-title">
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Terminal size={13} />
                Local CLI Status
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                disabled={busy}
                onClick={() => void handleRefreshStatus()}
              >
                <RefreshCw size={12} />
                Refresh
              </button>
            </div>

            {status.available ? (
              <div className="cli-auth-meta-grid">
                <div>
                  <span className="cli-auth-meta-label">Binary</span>
                  <code className="cli-auth-meta-val" title={status.binaryPath ?? ''}>
                    {status.binaryPath}
                  </code>
                </div>
                {status.version && (
                  <div>
                    <span className="cli-auth-meta-label">Version</span>
                    <code className="cli-auth-meta-val">{status.version}</code>
                  </div>
                )}
                {status.accountInfo && (
                  <div>
                    <span className="cli-auth-meta-label">Account</span>
                    <span className="cli-auth-meta-val">{status.accountInfo}</span>
                  </div>
                )}
              </div>
            ) : (
              <CliInstallPanel provider={provider} cliName={meta.cliName} onInstalled={onStatusChanged} />
            )}
          </div>

          {/* Signed-in state summary */}
          {status.available && isSignedIn && !isRunning && !showReauthOptions && (
            <div className="panel-block cli-auth-signed-in">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <CheckCircle2 size={20} style={{ color: 'var(--emerald)', flexShrink: 0 }} />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                    Ready to use {meta.name}
                  </div>
                  <div className="field-help">
                    {status.accountInfo
                      ? `Signed in as ${status.accountInfo}.`
                      : `Your local ${meta.cliName} CLI session is authenticated.`}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  onClick={() => setShowReauthOptions(true)}
                >
                  <LogIn size={14} />
                  Switch Account / Re-sign in
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() => void handleLogout()}
                >
                  <LogOut size={14} />
                  Sign Out
                </button>
              </div>
            </div>
          )}

          {/* Sign-In Action Choices (when installed & not currently running a flow) */}
          {status.available && (!isSignedIn || showReauthOptions) && !isRunning && (
            <div className="panel-block">
              <div className="panel-block-title">
                <span>Sign in directly inside AgenticDeck</span>
                <span className="badge emerald">No terminal needed</span>
              </div>
              <p className="field-help">
                Sign in using your browser right from here. If your browser displays an authorization
                code, you can paste it cleanly with <code>Ctrl+V</code> right below.
              </p>

              <div className="cli-auth-actions">
                <button
                  type="button"
                  id="btn-cli-login-browser"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void handleStartLogin()}
                >
                  <LogIn size={14} />
                  {provider === 'claude-code'
                    ? 'Sign in with Claude.ai (Browser)'
                    : provider === 'codex'
                      ? 'Sign in with ChatGPT (Browser)'
                      : 'Sign in with Google (Browser)'}
                </button>

                {provider !== 'claude-code' ? (
                  <button
                    type="button"
                    id="btn-cli-login-nobrowser"
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => void handleStartLogin({ noBrowser: true })}
                  >
                    <KeyRound size={14} />
                    {provider === 'codex' ? 'Sign in with a Device Code' : 'Sign in with Code (--no-browser)'}
                  </button>
                ) : (
                  <button
                    type="button"
                    id="btn-cli-login-console"
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => void handleStartLogin({ console: true })}
                  >
                    <KeyRound size={14} />
                    Sign in with Claude Console
                  </button>
                )}
              </div>

              {provider === 'antigravity' && (
                <p className="field-help">
                  Tip: Use <strong>Sign in with Code (--no-browser)</strong> if the automatic
                  browser redirect doesn&apos;t finish or displays a code to copy and paste.
                </p>
              )}
            </div>
          )}

          {/* Active Interactive Login Flow */}
          {isRunning && (
            <div className="panel-block cli-auth-running-card">
              <div className="cli-auth-running-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
                  <Loader2 size={15} className="streaming-pulse" style={{ color: 'var(--amber)' }} />
                  Waiting for {meta.name} sign-in...
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  disabled={busy}
                  onClick={() => void handleCancel()}
                >
                  Cancel
                </button>
              </div>

              {login.authUrl && (
                <div className="cli-auth-url-box">
                  <div className="field-help">
                    1. Open the sign-in page in your browser (if it didn&apos;t open automatically):
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <a
                      href={login.authUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-primary"
                      style={{ textDecoration: 'none' }}
                    >
                      <ExternalLink size={14} />
                      Open Sign-In Page in Browser
                    </a>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void copyText('url', login.authUrl!)}
                    >
                      {copiedKey === 'url' ? <Check size={14} /> : <Copy size={14} />}
                      {copiedKey === 'url' ? 'Copied URL' : 'Copy URL'}
                    </button>
                  </div>
                </div>
              )}

              {/* Built-in Paste Code Box — solves Windows PowerShell Ctrl+V issues permanently */}
              <div className={`cli-auth-code-box${login.needsCodeInput ? ' highlighted' : ''}`}>
                <label htmlFor="cli-auth-code-input">
                  {login.authUrl ? '2. ' : ''}
                  If your browser gives you a code, paste it here (<code>Ctrl+V</code>) and click Submit:
                </label>
                <div className="cli-auth-code-row">
                  <input
                    id="cli-auth-code-input"
                    type="text"
                    className="input-control"
                    placeholder="Paste authorization code from browser..."
                    value={codeInput}
                    autoFocus={login.needsCodeInput}
                    onChange={(e) => setCodeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSubmitCode(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    id="btn-cli-submit-code"
                    className="btn btn-primary"
                    disabled={submittingCode || !codeInput.trim()}
                    onClick={() => void handleSubmitCode(false)}
                  >
                    Submit Code
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={submittingCode}
                    title="Send Enter if the CLI asks you to press Enter to continue"
                    onClick={() => void handleSubmitCode(true)}
                  >
                    <CornerDownLeft size={13} />
                    Enter
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Tool & Command Permissions (grant right when connecting) */}
          {status.available && approvalMode && onApprovalModeChange && (
            <div className="panel-block">
              <div className="panel-block-title">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <ShieldCheck size={14} />
                  Tool &amp; Command Permissions
                </span>
                <span className="badge">
                  {provider === 'codex'
                    ? codexModeLabel(approvalMode, codexTransport)
                    : approvalMode === 'auto-all'
                    ? 'All Allowed'
                    : approvalMode === 'auto-edit'
                      ? provider === 'antigravity'
                        ? 'Auto-Edit (files)'
                        : 'Auto-Edit + Ask'
                      : provider === 'antigravity'
                        ? 'Read-only'
                        : 'Ask in Chat'}
                </span>
              </div>
              <p className="field-help">
                {provider === 'codex' && codexTransport === 'auto' ? (
                  <>
                    <strong>Ask</strong> asks in the chat before edits and commands, <strong>Auto-Edit</strong>{' '}
                    edits files in your project and asks before commands, <strong>Auto-All</strong> never asks and
                    has no sandbox. Permission rules apply in all three.
                  </>
                ) : provider === 'codex' ? (
                  <>
                    Codex can&apos;t ask for approval here, so each mode is a sandbox: <strong>Ask</strong> is
                    read-only, <strong>Auto-Edit</strong> edits and runs commands inside your project (MCP
                    tools allowed), <strong>Auto-All</strong> has no sandbox.
                  </>
                ) : provider === 'antigravity' ? (
                  <>
                    Antigravity CLI can&apos;t prompt for approval in headless mode: <strong>Ask</strong> is
                    read-only (unapproved edits and commands are auto-denied), <strong>Auto-Edit</strong> allows
                    file edits, and <strong>Auto-All</strong> allows all tools and commands.
                  </>
                ) : (
                  <>
                    Choose how {meta.name} handles web search, PowerShell/Bash commands, MCP tools, and
                    folders outside your project. In <strong>Ask</strong> or <strong>Auto-Edit</strong>,{' '}
                    <code>AgenticDeck</code> now prompts you interactively in chat so you can approve or
                    always-allow each request.
                  </>
                )}
              </p>
              <div className="segmented" role="group" aria-label="Provider tool permissions">
                {(['ask', 'auto-edit', 'auto-all'] as ApprovalMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={approvalMode === mode ? 'active' : ''}
                    onClick={() => void onApprovalModeChange(mode)}
                  >
                    {provider === 'codex'
                      ? codexModeLabel(mode, codexTransport)
                      : mode === 'ask'
                      ? provider === 'antigravity'
                        ? 'Read-only'
                        : 'Ask in Chat'
                      : mode === 'auto-edit'
                        ? provider === 'antigravity'
                          ? 'Auto-Edit (files)'
                          : 'Auto-Edit + Ask'
                        : 'Allow All (Auto-All)'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {provider === 'codex' && status.available && (
            <div className="panel-block">
              <div className="panel-block-title">Approval cards (all Codex chats)</div>
              <p className="field-help">{CODEX_TRANSPORT_HELP[codexTransport]}</p>
              <div className="segmented" role="group" aria-label="Codex approval cards">
                {(['auto', 'exec'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={codexTransport === value ? 'active' : ''}
                    aria-pressed={codexTransport === value}
                    onClick={() => void changeCodexTransport(value)}
                  >
                    {value === 'auto' ? 'On (recommended)' : 'Off (codex exec)'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Live Sanitized CLI Output Log */}
          {login.output && (
            <div className="field-group">
              <label>CLI Sign-In Output</label>
              <pre ref={logRef} className="cli-auth-log">
                {login.output}
              </pre>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {isSignedIn ? 'Done' : 'Close'}
          </button>
        </div>
      </div>
    </div>
  );
};
