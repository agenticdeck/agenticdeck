import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderPlus,
  GitFork,
  KeyRound,
  Loader2,
  LogOut,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import { api } from '../api';
import { copyTextToClipboard } from '../utils/clipboard';
import { inGamingMode, lockedLoginText } from '../utils/keychain-lock';
import type {
  BlenderMcpSetupStep,
  GitHubAuthState,
  GitHubDeviceCode,
} from '../types';

interface GitHubAuthModalProps {
  auth: GitHubAuthState;
  initialClientId: string;
  onSaveClientId: (clientId: string) => Promise<void>;
  onAuthChanged: () => Promise<void>;
  onClose: () => void;
}

const GITHUB_NEW_TOKEN_URL =
  'https://github.com/settings/tokens/new?scopes=repo,read:org,read:user,workflow&description=AgenticDeck';
const GITHUB_NEW_OAUTH_APP_URL = 'https://github.com/settings/applications/new';

export const GitHubAuthModal: React.FC<GitHubAuthModalProps> = ({
  auth,
  initialClientId,
  onSaveClientId,
  onAuthChanged,
  onClose,
}) => {
  const [savedClientId, setSavedClientId] = useState(initialClientId.trim());
  const hasSavedClientId = Boolean(savedClientId);
  const [mode, setMode] = useState<'token' | 'oauth'>(hasSavedClientId ? 'oauth' : 'token');
  const [patToken, setPatToken] = useState('');
  const [clientId, setClientId] = useState(initialClientId);
  const [showClientIdInput, setShowClientIdInput] = useState(!hasSavedClientId);
  const [savingClientId, setSavingClientId] = useState(false);
  const [device, setDevice] = useState<GitHubDeviceCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const pollTimer = useRef<number | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  const [setupSteps, setSetupSteps] = useState<BlenderMcpSetupStep[] | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, []);

  // Installs gh, signs it in with the AgenticDeck token, and wires git credentials/identity
  const runCliSetup = async () => {
    setSettingUp(true);
    setSetupSteps(null);
    try {
      const res = await api.setupGitHubCli();
      setSetupSteps(res.steps);
      if (res.connected !== auth.connected) await onAuthChanged();
      if (res.ok) {
        setError('');
        setStatusText(
          `GitHub ready${res.user ? ` as @${res.user.login}` : ''} — gh installed and git push/pull authenticated.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSettingUp(false);
    }
  };

  const schedulePoll = (code: string, intervalSec: number, cid: string) => {
    pollTimer.current = window.setTimeout(
      async () => {
        try {
          const res = await api.pollGitHubDeviceFlow(code, cid);
          if (res.status === 'authorized') {
            setDevice(null);
            setStatusText(`Signed in as @${res.user.login}`);
            await onAuthChanged();
            void runCliSetup();
            return;
          }
          if (res.status === 'pending') {
            schedulePoll(code, res.interval ?? intervalSec, cid);
            return;
          }
          setError(res.error);
          setDevice(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          setDevice(null);
        }
      },
      Math.max(2, intervalSec) * 1000,
    );
  };

  const handleConnectToken = async () => {
    if (!patToken.trim()) return;
    setError('');
    setStatusText('');
    setBusy(true);
    try {
      const res = await api.connectGitHubToken(patToken.trim());
      setPatToken('');
      setStatusText(`Signed in as @${res.user.login}`);
      await onAuthChanged();
      void runCliSetup();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportGh = async () => {
    setError('');
    setStatusText('');
    setBusy(true);
    try {
      const res = await api.importGitHubFromGh();
      setStatusText(`Imported gh CLI login (@${res.user.login})`);
      await onAuthChanged();
      void runCliSetup();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveClientId = async (nextValue: string) => {
    const trimmed = nextValue.trim();
    setSavingClientId(true);
    setError('');
    try {
      await onSaveClientId(trimmed);
      setSavedClientId(trimmed);
      setClientId(trimmed);
      setShowClientIdInput(!trimmed);
      setStatusText(trimmed ? 'GitHub OAuth Client ID saved.' : 'GitHub OAuth Client ID cleared.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingClientId(false);
    }
  };

  const handleStartOAuth = async () => {
    setError('');
    setStatusText('');
    setBusy(true);
    try {
      const trimmed = clientId.trim();
      const started = await api.startGitHubDeviceFlow(trimmed);
      if (trimmed && trimmed !== savedClientId) {
        setSavedClientId(trimmed);
        await onSaveClientId(trimmed);
      }
      setDevice(started);
      setStatusText('Waiting for authorization on github.com...');
      schedulePoll(started.deviceCode, started.interval, trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    await api.logoutGitHub();
    await onAuthChanged();
    onClose();
  };

  const copyCode = async (code: string) => {
    if (!(await copyTextToClipboard(code))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Connect GitHub</h3>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-content">
          {error && <div className="toast-banner error">{error}</div>}
          {statusText && !error && <div className="toast-banner success">{statusText}</div>}

          {!auth.locked && (
            <div className="mcp-action-bar">
              <button
                type="button"
                id="btn-setup-github-cli"
                className="btn btn-primary"
                disabled={settingUp || busy}
                onClick={() => void runCliSetup()}
                title="Installs the GitHub CLI (gh) if missing, signs it in, configures git credentials for github.com, and fills in a missing git commit identity"
              >
                {settingUp ? <Loader2 size={13} className="streaming-pulse" /> : <Wrench size={13} />}
                {settingUp
                  ? 'Setting up GitHub tools...'
                  : setupSteps
                    ? 'Re-run GitHub Setup'
                    : 'Quick Setup GitHub Tools (Auto-Install)'}
              </button>
            </div>
          )}

          {settingUp && (
            <div className="panel-block">
              <div className="setup-running-row">
                <Loader2 size={14} className="streaming-pulse tone-amber" />
                <span>
                  Installing <code>gh</code> if needed, signing it in, and configuring <code>git</code>{' '}
                  credentials for github.com...
                </span>
              </div>
            </div>
          )}

          {setupSteps && setupSteps.length > 0 && (
            <div className="panel-block">
              <div className="panel-block-title">
                <span>GitHub Setup Steps</span>
                <button
                  type="button"
                  className="btn-icon btn-icon-xs"
                  onClick={() => setSetupSteps(null)}
                  title="Dismiss checklist"
                  aria-label="Dismiss checklist"
                >
                  <X size={12} />
                </button>
              </div>
              <div className="setup-steps-list">
                {setupSteps.map((step) => (
                  <div key={step.id} className="setup-step-row">
                    {step.status === 'ok' ? (
                      <CheckCircle2 size={14} className="setup-step-icon tone-emerald" />
                    ) : (
                      <AlertTriangle
                        size={14}
                        className={`setup-step-icon ${step.status === 'error' ? 'tone-coral' : 'tone-amber'}`}
                      />
                    )}
                    <div className="flex-1">
                      <div className="setup-step-title">{step.label}</div>
                      <div className="field-help break-word">
                        {step.detail}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {auth.locked ? (
            <div className="panel-block">
              <div className="panel-block-title">
                <span>{lockedLoginText('GitHub', inGamingMode()).label}</span>
              </div>
              <div className="field-help">{lockedLoginText('GitHub', inGamingMode()).detail}</div>
            </div>
          ) : auth.connected && auth.user ? (
            <>
              <div className="panel-block">
                <div className="gh-profile-row">
                  {auth.user.avatarUrl && (
                    <img
                      src={auth.user.avatarUrl}
                      alt={auth.user.login}
                      className="gh-avatar-md"
                    />
                  )}
                  <div>
                    <div className="gh-profile-name">{auth.user.name || auth.user.login}</div>
                    <div className="pr-item-meta">@{auth.user.login} · {auth.viaGh ? 'Signed in through the GitHub CLI (gh)' : 'Token encrypted locally'}</div>
                  </div>
                </div>
              </div>

              <div className="panel-block">
                <div className="panel-block-title">
                  <span>OAuth App Client ID</span>
                </div>
                {showClientIdInput ? (
                  <>
                    <div className="field-group">
                      <input
                        id="gh-connected-client-id"
                        className="input-control"
                        aria-label="GitHub OAuth App Client ID"
                        value={clientId}
                        onChange={(e) => setClientId(e.target.value)}
                        placeholder="Ov23li..."
                      />
                    </div>
                    <div className="row-wrap-8">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={savingClientId || clientId.trim() === savedClientId}
                        onClick={() => void handleSaveClientId(clientId)}
                      >
                        {savingClientId ? 'Saving…' : 'Save Client ID'}
                      </button>
                      {hasSavedClientId && (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={savingClientId}
                            onClick={() => {
                              setClientId(savedClientId);
                              setShowClientIdInput(false);
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            disabled={savingClientId}
                            onClick={() => void handleSaveClientId('')}
                          >
                            Clear
                          </button>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="col-gap-8">
                    <p className="field-help">
                      Saved Client ID: <code>{savedClientId}</code>
                    </p>
                    <div className="row-gap-8">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={savingClientId}
                        onClick={() => setShowClientIdInput(true)}
                      >
                        Change
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={savingClientId}
                        onClick={() => void handleSaveClientId('')}
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {auth.ghCliAvailable && (
                <div className="panel-block">
                  <div className="panel-block-title">
                    <span className="row-inline">
                      <Terminal size={13} />
                      GitHub CLI Detected
                    </span>
                    <span className="badge emerald">1-click</span>
                  </div>
                  <p className="field-help">
                    You&apos;re already signed in to <code>gh</code> on this machine. Use that
                    login here too, with no codes.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => void handleImportGh()}
                  >
                    Connect using local gh CLI
                  </button>
                </div>
              )}

              <div className="segmented self-start" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'token'}
                  className={mode === 'token' ? 'active' : ''}
                  onClick={() => {
                    setMode('token');
                    setError('');
                  }}
                >
                  Quick Token (Fastest)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'oauth'}
                  className={mode === 'oauth' ? 'active' : ''}
                  onClick={() => {
                    setMode('oauth');
                    setError('');
                  }}
                >
                  OAuth Device Flow
                </button>
              </div>

              {mode === 'token' ? (
                <div className="panel-block">
                  <p className="field-help">
                    1. Click below to open GitHub with <code>repo</code>, <code>read:org</code>,{' '}
                    <code>read:user</code> &amp; <code>workflow</code> already checked, scroll down, and click{' '}
                    <strong>Generate token</strong>.
                  </p>
                  <a
                    href={GITHUB_NEW_TOKEN_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-secondary"
                  >
                    <ExternalLink size={14} />
                    Open GitHub &amp; Generate Token
                  </a>

                  <div className="field-group mt-1">
                    <label htmlFor="gh-pat-input">2. Paste your token here</label>
                    <input
                      id="gh-pat-input"
                      type="password"
                      className="input-control"
                      value={patToken}
                      onChange={(e) => setPatToken(e.target.value)}
                      placeholder="ghp_... or github_pat_..."
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleConnectToken();
                      }}
                    />
                  </div>
                  <p className="field-help">
                    Encrypted on this computer (how: Settings → About). Never sent anywhere except{' '}
                    <code>github.com</code>.
                  </p>
                </div>
              ) : device ? (
                <div className="device-code-box">
                  <span className="field-help">Paste this one-time code on GitHub (opening the page copies it):</span>
                  <div className="device-code-value">{device.userCode}</div>
                  <div className="row-center-8">
                    <button type="button" className="btn btn-secondary" onClick={() => void copyCode(device.userCode)}>
                      {copied ? <Check size={14} /> : <Copy size={14} />}
                      {copied ? 'Copied' : 'Copy Code'}
                    </button>
                    <a
                      href={device.verificationUri}
                      onClick={() => void copyCode(device.userCode)}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-primary"
                    >
                      <ExternalLink size={14} />
                      Open github.com/login/device
                    </a>
                  </div>
                </div>
              ) : (
                <div className="panel-block">
                  {showClientIdInput ? (
                    <>
                      <div className="field-group">
                        <label htmlFor="gh-device-client-id">GitHub OAuth App Client ID</label>
                        <input
                          id="gh-device-client-id"
                          className="input-control"
                          value={clientId}
                          onChange={(e) => setClientId(e.target.value)}
                          placeholder="Ov23li..."
                        />
                      </div>
                      <div className="row-wrap-8">
                        {clientId.trim() !== savedClientId && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={savingClientId}
                            onClick={() => void handleSaveClientId(clientId)}
                          >
                            {savingClientId ? 'Saving…' : 'Save Client ID'}
                          </button>
                        )}
                        {hasSavedClientId && (
                          <button
                            type="button"
                            className="btn btn-danger"
                            disabled={savingClientId}
                            onClick={() => void handleSaveClientId('')}
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <p className="field-help">
                        Create a free app at{' '}
                        <a
                          href={GITHUB_NEW_OAUTH_APP_URL}
                          target="_blank"
                          rel="noreferrer"
                          className="tone-accent"
                        >
                          github.com/settings/applications/new
                        </a>{' '}
                        with <strong>Enable Device Flow</strong> checked (no secret needed).
                      </p>
                    </>
                  ) : (
                    <div className="col-gap-8">
                      <p className="field-help">
                        OAuth Client ID configured (<code>{savedClientId}</code>). Click below to
                        authorize in your browser.
                      </p>
                      <div className="row-gap-8">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={savingClientId}
                          onClick={() => setShowClientIdInput(true)}
                        >
                          Change Client ID
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={savingClientId}
                          onClick={() => void handleSaveClientId('')}
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          {auth.connected ? (
            <>
              <button type="button" className="btn btn-danger" onClick={() => void handleLogout()}>
                <LogOut size={14} />
                Disconnect
              </button>
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Done
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Close
              </button>
              {auth.locked ? null : mode === 'token' ? (
                <button
                  type="button"
                  id="btn-connect-gh-token"
                  className="btn btn-primary"
                  disabled={busy || !patToken.trim()}
                  onClick={() => void handleConnectToken()}
                >
                  <KeyRound size={14} />
                  {busy ? 'Connecting...' : 'Connect Token'}
                </button>
              ) : (
                !device && (
                  <button
                    type="button"
                    id="btn-start-gh-oauth"
                    className="btn btn-primary"
                    disabled={busy || !clientId.trim()}
                    onClick={() => void handleStartOAuth()}
                  >
                    {busy ? 'Starting...' : 'Sign in with GitHub'}
                  </button>
                )
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

interface AddWorkspaceModalProps {
  onAdd: (folderPath: string, name?: string) => Promise<void>;
  onClose: () => void;
}

export const AddWorkspaceModal: React.FC<AddWorkspaceModalProps> = ({ onAdd, onClose }) => {
  const [folderPath, setFolderPath] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const desktopBridge = (
    window as unknown as {
      localCodeDesktop?: { isDesktop?: boolean; pickFolder?: () => Promise<string | null> };
    }
  ).localCodeDesktop;

  const handleBrowse = async () => {
    if (!desktopBridge?.pickFolder) return;
    const picked = await desktopBridge.pickFolder();
    if (picked) {
      setFolderPath(picked);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!folderPath.trim()) return;
    setError('');
    setSaving(true);
    try {
      await onAdd(folderPath.trim(), name.trim() || undefined);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="modal-header">
          <h3>Open Local Repository</h3>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-content">
          {error && <div className="toast-banner error">{error}</div>}
          <div className="field-group">
            <label htmlFor="ws-path">Folder Path</label>
            <div className="row-gap-6">
              <input
                id="ws-path"
                className="input-control"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="/path/to/your/project"
                autoFocus
              />
              {desktopBridge?.pickFolder && (
                <button
                  type="button"
                  id="btn-browse-workspace"
                  className="btn btn-secondary shrink-0"
                  onClick={() => void handleBrowse()}
                >
                  Browse...
                </button>
              )}
            </div>
          </div>
          <div className="field-group">
            <label htmlFor="ws-name">Display Name (Optional)</label>
            <input
              id="ws-name"
              className="input-control"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Defaults to folder name"
            />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving || !folderPath.trim()}>
            <FolderPlus size={14} />
            {saving ? 'Opening...' : 'Open Workspace'}
          </button>
        </div>
      </form>
    </div>
  );
};

interface NewWorktreeChatModalProps {
  onCreate: (branchName: string, title?: string) => Promise<void>;
  onClose: () => void;
}

export const NewWorktreeChatModal: React.FC<NewWorktreeChatModalProps> = ({ onCreate, onClose }) => {
  const [branchName, setBranchName] = useState('');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setCreating(true);
    try {
      await onCreate(branchName.trim(), title.trim() || undefined);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="modal-header">
          <h3>New Isolated Worktree Chat</h3>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-content">
          {error && <div className="toast-banner error">{error}</div>}
          <p className="field-help">
            Creates an isolated <code>git worktree</code> on its own branch so this chat can edit files in
            parallel without affecting your main checkout.
          </p>
          <div className="field-group">
            <label htmlFor="wt-branch">Branch Name (Optional)</label>
            <input
              id="wt-branch"
              className="input-control"
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="feat/parallel-task (auto-generated if blank)"
              autoFocus
            />
          </div>
          <div className="field-group">
            <label htmlFor="wt-title">Chat Title (Optional)</label>
            <input
              id="wt-title"
              className="input-control"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Defaults to branch name"
            />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={creating}>
            <GitFork size={14} />
            {creating ? 'Creating Worktree...' : 'Create Isolated Chat'}
          </button>
        </div>
      </form>
    </div>
  );
};
