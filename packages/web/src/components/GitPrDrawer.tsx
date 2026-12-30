import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CloudDownload,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Github,
  Link2,
  Loader2,
  Lock,
  MessageSquarePlus,
  RefreshCw,
  Search,
  Sparkles,
  UploadCloud,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  GitBranchInfo,
  GitHubAuthState,
  GitHubRepoInfo,
  GitStatusInfo,
  PullRequestInfo,
  Session,
  Workspace,
  ReviewTarget,
} from '../types';
import { DiffViewer } from './DiffViewer';
import { ChangeFolderPanel } from './ChangeFolderPanel';

interface GitPrDrawerProps {
  workspaceId: string | null;
  workspaces: Workspace[];
  sessionId: string | null;
  modelId: string | null;
  initialStatus?: GitStatusInfo | null;
  githubAuth: GitHubAuthState;
  onOpenGitHubAuth: () => void;
  onWorkspaceActivated: (workspace: Workspace, session?: Session) => Promise<void>;
  onInjectPrompt: (prompt: string) => void;
  /** Opens the code review dialog for the current branch or a PR. */
  onCodeReview: (target: ReviewTarget, label: string) => void;
  onClose: () => void;
  onGitUpdated: () => void;
}

export const GitPrDrawer: React.FC<GitPrDrawerProps> = ({
  workspaceId,
  workspaces,
  sessionId,
  modelId,
  initialStatus,
  githubAuth,
  onOpenGitHubAuth,
  onWorkspaceActivated,
  onInjectPrompt,
  onCodeReview,
  onClose,
  onGitUpdated,
}) => {
  const [tab, setTab] = useState<'git' | 'prs'>('git');
  const [status, setStatus] = useState<GitStatusInfo | null>(initialStatus ?? null);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [defaultBase, setDefaultBase] = useState('main');
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState('');

  // GitHub Repo & Branch Picker state
  const [ghRepos, setGhRepos] = useState<GitHubRepoInfo[]>([]);
  const [ghReposLoading, setGhReposLoading] = useState(false);
  const [repoSearch, setRepoSearch] = useState('');
  const [selectedRepoFullName, setSelectedRepoFullName] = useState('');
  const [ghRepoBranches, setGhRepoBranches] = useState<Array<{ name: string; protected: boolean }>>([]);
  const [ghBranchesLoading, setGhBranchesLoading] = useState(false);
  const [selectedGhBranch, setSelectedGhBranch] = useState('');
  const [defaultCloneRoot, setDefaultCloneRoot] = useState('');
  const [customCloneDir, setCustomCloneDir] = useState('');
  const [showClonePath, setShowClonePath] = useState(false);

  // "Always push" workflow (per workspace)
  const activeWs = workspaces.find((w) => w.id === workspaceId) ?? null;
  const [autoPush, setAutoPush] = useState(Boolean(activeWs?.autoPush));
  const [workBranch, setWorkBranch] = useState(activeWs?.workBranch || 'work');
  const [writeRules, setWriteRules] = useState(true);
  const [syncSaving, setSyncSaving] = useState(false);
  const [syncSteps, setSyncSteps] = useState<string[] | null>(null);

  // A folder linked to a GitHub repo is locked to it; the picker is only for opening another repo
  const [showRepoPicker, setShowRepoPicker] = useState(false);
  const linkedRepo =
    status?.isRepo && status.remoteOwner && status.remoteRepo ? `${status.remoteOwner}/${status.remoteRepo}` : null;

  // Always mirror the active folder's saved settings (and reset when switching folders)
  useEffect(() => {
    setAutoPush(Boolean(activeWs?.autoPush));
    setWorkBranch(activeWs?.workBranch || 'work');
    setSyncSteps(null);
    setShowRepoPicker(false);
  }, [workspaceId, activeWs?.autoPush, activeWs?.workBranch]);


  const syncDirty =
    autoPush !== Boolean(activeWs?.autoPush) || (workBranch.trim() || null) !== (activeWs?.workBranch ?? null);

  const handleSaveGitSync = async () => {
    if (!workspaceId) return;
    setSyncSaving(true);
    setNotice(null);
    setSyncSteps(null);
    try {
      const res = await api.updateGitSync(workspaceId, {
        autoPush,
        workBranch: workBranch.trim() || null,
        writeRules: autoPush && writeRules,
      });
      setSyncSteps(res.steps);
      setNotice({
        kind: 'success',
        text: autoPush
          ? `Auto-push on: every chat turn here is committed and pushed to ${workBranch.trim() || 'the current branch'}.`
          : 'Auto-push turned off for this repo.',
      });
      onGitUpdated();
      if (workspaceId) setStatus((await api.getGitStatus(workspaceId)).status);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      onGitUpdated();
    } finally {
      setSyncSaving(false);
    }
  };

  const [newBranch, setNewBranch] = useState('');
  const [commitMsg, setCommitMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);

  // PR state
  const [prs, setPrs] = useState<PullRequestInfo[]>([]);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBase, setPrBase] = useState('main');
  const [prDraft, setPrDraft] = useState(false);

  const loadGit = useCallback(async () => {
    if (!workspaceId) {
      setStatus(null);
      setBranches([]);
      return;
    }
    try {
      const data = await api.getGitStatus(workspaceId);
      setStatus(data.status);
      setBranches(data.branches);
      setDefaultBase(data.defaultBase);
      setPrBase(data.defaultBase);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  }, [workspaceId]);

  const loadGitHubRepos = useCallback(async () => {
    if (!githubAuth.connected) {
      setGhRepos([]);
      return;
    }
    setGhReposLoading(true);
    try {
      const res = await api.listGitHubRepos();
      setGhRepos(res.repos);
      setDefaultCloneRoot(res.defaultCloneRoot);
      setSelectedRepoFullName((prev) => {
        if (prev && res.repos.some((r) => r.fullName === prev)) return prev;
        const activeRemote =
          status?.remoteOwner && status?.remoteRepo
            ? `${status.remoteOwner}/${status.remoteRepo}`.toLowerCase()
            : null;
        const matched = activeRemote
          ? res.repos.find((r) => r.fullName.toLowerCase() === activeRemote)
          : null;
        return matched?.fullName ?? res.repos[0]?.fullName ?? '';
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGhReposLoading(false);
    }
  }, [githubAuth.connected, status?.remoteOwner, status?.remoteRepo]);

  const loadPrs = useCallback(async () => {
    if (!githubAuth.connected || !workspaceId) return;
    try {
      const data = await api.listPullRequests(workspaceId, 'open');
      setPrs(data.prs);
    } catch {
      setPrs([]);
    }
  }, [githubAuth.connected, workspaceId]);

  useEffect(() => {
    void loadGit();
  }, [loadGit]);

  useEffect(() => {
    if (githubAuth.connected) {
      void loadGitHubRepos();
    }
  }, [githubAuth.connected, loadGitHubRepos]);

  useEffect(() => {
    if (tab === 'prs' && githubAuth.connected && workspaceId) {
      void loadPrs();
    }
  }, [tab, workspaceId, githubAuth.connected, loadPrs]);

  const filteredRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    if (!q) return ghRepos;
    return ghRepos.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        (r.description ?? '').toLowerCase().includes(q)
    );
  }, [ghRepos, repoSearch]);

  const selectedRepo = useMemo(
    () => ghRepos.find((r) => r.fullName === selectedRepoFullName) ?? filteredRepos[0] ?? null,
    [ghRepos, selectedRepoFullName, filteredRepos]
  );

  // Fetch remote branches whenever selected GitHub repo changes
  useEffect(() => {
    if (!githubAuth.connected || !selectedRepo) {
      setGhRepoBranches([]);
      setSelectedGhBranch('');
      return;
    }
    let cancelled = false;
    setGhBranchesLoading(true);
    setSelectedGhBranch(selectedRepo.defaultBranch);
    void api
      .listGitHubRepoBranches(selectedRepo.owner, selectedRepo.name)
      .then((res) => {
        if (cancelled) return;
        setGhRepoBranches(res.branches);
        if (res.branches.length > 0 && !res.branches.some((b) => b.name === selectedRepo.defaultBranch)) {
          setSelectedGhBranch(res.branches[0].name);
        }
      })
      .catch(() => {
        if (!cancelled) setGhRepoBranches([]);
      })
      .finally(() => {
        if (!cancelled) setGhBranchesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [githubAuth.connected, selectedRepo]);

  const matchedLocalWorkspace = useMemo(() => {
    if (!selectedRepo) return null;
    const target = selectedRepo.fullName.toLowerCase();
    return (
      workspaces.find((w) => w.repoFullName?.toLowerCase() === target) ??
      null
    );
  }, [selectedRepo, workspaces]);

  const handleUseGitHubRepo = async () => {
    if (!selectedRepo) return;
    setBusy(true);
    setNotice(null);
    try {
      const targetBranch = selectedGhBranch || selectedRepo.defaultBranch;
      if (matchedLocalWorkspace) {
        await api.fetchGitOrigin(matchedLocalWorkspace.id).catch(() => undefined);
        if (targetBranch && matchedLocalWorkspace.gitBranch !== targetBranch) {
          await api.switchOrCreateBranch(matchedLocalWorkspace.id, targetBranch, false);
        }
        await onWorkspaceActivated(matchedLocalWorkspace);
        onGitUpdated();
        setNotice({
          kind: 'success',
          text: `Switched to ${selectedRepo.fullName} (${targetBranch}).`,
        });
      } else {
        const res = await api.cloneGitHubRepo({
          cloneUrl: selectedRepo.cloneUrl,
          repoName: selectedRepo.name,
          branch: targetBranch,
          targetDir: customCloneDir.trim() || undefined,
        });
        setCustomCloneDir('');
        await onWorkspaceActivated(res.workspace, res.session);
        onGitUpdated();
        setNotice({
          kind: 'success',
          text: `Cloned ${selectedRepo.fullName} (${targetBranch}) to ${res.clonedPath}.`,
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleInitOrLinkCurrentFolder = async (withSelectedRepo: boolean) => {
    if (!workspaceId) return;
    setBusy(true);
    setNotice(null);
    try {
      const remoteUrl = withSelectedRepo && selectedRepo ? selectedRepo.cloneUrl : undefined;
      const defaultBranch =
        withSelectedRepo && selectedRepo ? selectedGhBranch || selectedRepo.defaultBranch : 'main';
      const data = await api.initGitRepo(workspaceId, { remoteUrl, defaultBranch });
      setStatus(data.status);
      setBranches(data.branches);
      setDefaultBase(data.defaultBase);
      setPrBase(data.defaultBase);
      onGitUpdated();
      setNotice({
        kind: 'success',
        text: remoteUrl
          ? `Initialized Git & linked origin to ${selectedRepo?.fullName}.`
          : 'Initialized Git repository in this folder.',
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleFetchBranches = async () => {
    if (!workspaceId) return;
    setBusy(true);
    setNotice(null);
    try {
      const data = await api.fetchGitOrigin(workspaceId);
      setStatus(data.status);
      setBranches(data.branches);
      setDefaultBase(data.defaultBase);
      onGitUpdated();
      setNotice({ kind: 'success', text: 'Fetched latest branches from origin.' });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSelectFile = async (filePath: string) => {
    if (!workspaceId) return;
    setSelectedFile(filePath);
    try {
      const { diff } = await api.getGitDiff(workspaceId, { file: filePath });
      setFileDiff(diff || '(No unstaged diff — file may be newly untracked or already staged)');
    } catch (err) {
      setFileDiff(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateBranch = async () => {
    if (!workspaceId || !newBranch.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.switchOrCreateBranch(workspaceId, newBranch.trim(), true);
      setNewBranch('');
      await loadGit();
      onGitUpdated();
      setNotice({ kind: 'success', text: `Switched to new branch.` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchBranch = async (branchName: string) => {
    if (!workspaceId || !branchName) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.switchOrCreateBranch(workspaceId, branchName, false);
      await loadGit();
      onGitUpdated();
      setNotice({ kind: 'success', text: `Switched to branch ${branchName}.` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDraftCommit = async () => {
    if (!workspaceId) return;
    setBusy(true);
    setNotice(null);
    try {
      const { message } = await api.draftCommitMessage(workspaceId, modelId ?? undefined);
      setCommitMsg(message);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!workspaceId || !commitMsg.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.commitChanges(workspaceId, commitMsg.trim());
      setCommitMsg('');
      setSelectedFile(null);
      setFileDiff('');
      await loadGit();
      onGitUpdated();
      setNotice({ kind: 'success', text: `Committed ${res.commitSha.slice(0, 8)}` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDraftPr = async () => {
    if (!workspaceId) return;
    setBusy(true);
    setNotice(null);
    try {
      const drafted = await api.draftPullRequest(workspaceId, {
        base: prBase || defaultBase,
        mainModelId: modelId ?? undefined,
        sessionId: sessionId ?? undefined,
      });
      setPrTitle(drafted.title);
      setPrBody(drafted.body);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePr = async () => {
    if (!workspaceId || !prTitle.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const { pr } = await api.createPullRequest(workspaceId, {
        title: prTitle.trim(),
        body: prBody,
        base: prBase || defaultBase,
        draft: prDraft,
        push: true,
      });
      setPrTitle('');
      setPrBody('');
      await loadPrs();
      setNotice({ kind: 'success', text: `Opened PR #${pr.number}: ${pr.htmlUrl}` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleImportComments = async (pr: PullRequestInfo) => {
    if (!workspaceId) return;
    setBusy(true);
    setNotice(null);
    try {
      const { comments } = await api.getPullRequestComments(workspaceId, pr.number);
      if (comments.length === 0) {
        setNotice({ kind: 'error', text: `PR #${pr.number} has no review comments.` });
        return;
      }
      const formatted = comments
        .map((c) => {
          const loc = c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : '';
          return `- @${c.author}${loc}: ${c.body}`;
        })
        .join('\n');
      onInjectPrompt(
        `Please review and address these comments from GitHub PR #${pr.number} ("${pr.title}"):\n\n${formatted}`
      );
      setNotice({ kind: 'success', text: `Loaded ${comments.length} PR comments into composer.` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="right-drawer" aria-label="Git and Pull Requests">
      <div className="drawer-header">
        <div className="drawer-tabs">
          <button
            type="button"
            className={`drawer-tab${tab === 'git' ? ' active' : ''}`}
            onClick={() => setTab('git')}
          >
            <GitBranch size={14} />
            Git
            {status?.isRepo && !status.clean && (
              <span className="badge amber">{status.files.length}</span>
            )}
          </button>
          <button
            type="button"
            className={`drawer-tab${tab === 'prs' ? ' active' : ''}`}
            onClick={() => setTab('prs')}
          >
            <GitPullRequest size={14} />
            Pull Requests
          </button>
        </div>
        <div className="drawer-header-actions">
          <button
            type="button"
            className="btn-icon"
            title="Refresh Git status & GitHub repositories"
            aria-label="Refresh Git status and GitHub repositories"
            onClick={() => {
              void loadGit();
              if (githubAuth.connected) void loadGitHubRepos();
              if (tab === 'prs') void loadPrs();
            }}
          >
            <RefreshCw size={14} />
          </button>
          <button
            type="button"
            className="btn-icon"
            title="Close drawer"
            aria-label="Close drawer"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="drawer-body">
        {notice && (
          <div className={`toast-banner ${notice.kind}`}>
            <span className="break-word">{notice.text}</span>
            <button type="button" title="Dismiss notice" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
              <X size={13} />
            </button>
          </div>
        )}

        {tab === 'git' && activeWs && (
          <ChangeFolderPanel
            workspace={activeWs}
            onRelocated={(ws, warnings) => {
              setNotice({
                kind: warnings.length > 0 ? 'error' : 'success',
                text: [`Folder changed to ${ws.path}.`, ...warnings].join(' '),
              });
              onGitUpdated();
              void loadGit();
            }}
          />
        )}
        {tab === 'git' ? (
          <>
            {/* Folder already linked to GitHub: locked to that repo (picker only for opening another) */}
            {linkedRepo && !showRepoPicker ? (
              <div className="panel-block">
                <div className="panel-block-title">
                  <span className="row-inline">
                    <Github size={13} />
                    Linked Repository
                  </span>
                  <span className="badge" title="This chat group is locked to this repository">
                    <Lock size={10} /> locked
                  </span>
                </div>
                <a
                  href={`https://github.com/${linkedRepo}`}
                  target="_blank"
                  rel="noreferrer"
                  className="linked-repo-name"
                  title="Open on GitHub"
                >
                  {linkedRepo}
                  <ExternalLink size={12} />
                </a>
                <p className="field-help">
                  On branch <code>{status?.branch ?? '?'}</code>. Every chat in this group works in this folder and
                  repository.
                </p>
                <button
                  type="button"
                  className="mcp-tools-toggle self-start"
                  onClick={() => setShowRepoPicker(true)}
                >
                  Clone or open a different repository…
                </button>
              </div>
            ) : (
              <div className="panel-block">
                <div className="panel-block-title">
                  <span className="row-inline">
                    <Github size={13} />
                    {linkedRepo ? 'Open a Different Repository' : 'GitHub Repository'}
                  </span>
                  {linkedRepo ? (
                    <button
                      type="button"
                      className="btn-icon btn-icon-xs"
                      title="Back to the linked repository"
                      aria-label="Back to the linked repository"
                      onClick={() => setShowRepoPicker(false)}
                    >
                      <X size={12} />
                    </button>
                  ) : (
                    githubAuth.connected &&
                    githubAuth.user && <span className="badge emerald">@{githubAuth.user.login}</span>
                  )}
                </div>

                {linkedRepo && (
                  <p className="field-help">
                    Opens or clones another repository as a <strong>new chat group</strong>. This folder stays
                    linked to <code>{linkedRepo}</code>.
                  </p>
                )}
                {!githubAuth.connected ? (
                  <>
                    <p className="field-help">
                      Connect GitHub to pick any of your repositories &amp; branches right here and clone
                      them in one click.
                    </p>
                    <button type="button" className="btn btn-primary" onClick={onOpenGitHubAuth}>
                      <Github size={14} />
                      Connect GitHub Account
                    </button>
                  </>
                ) : ghReposLoading && ghRepos.length === 0 ? (
                  <div className="gh-loading-row">
                    <Loader2 size={13} className="streaming-pulse" />
                    Loading your GitHub repositories...
                  </div>
                ) : (
                  <>
                    <div className="cli-search-wrap">
                      <Search size={12} />
                      <input
                        className="input-control input-sm"
                        placeholder="Filter repositories..."
                        value={repoSearch}
                        onChange={(e) => setRepoSearch(e.target.value)}
                      />
                    </div>

                    <select
                      id="github-repo-select"
                      className="select-control"
                      value={selectedRepo?.fullName ?? ''}
                      onChange={(e) => setSelectedRepoFullName(e.target.value)}
                      disabled={busy || filteredRepos.length === 0}
                    >
                      {filteredRepos.length === 0 && (
                        <option value="">No repositories match</option>
                      )}
                      {filteredRepos.map((repo) => (
                        <option key={repo.id} value={repo.fullName}>
                          {repo.private ? '🔒 ' : ''}
                          {repo.fullName}
                        </option>
                      ))}
                    </select>

                    {selectedRepo && (
                      <>
                        <div className="field-group field-group-tight">
                          <label htmlFor="github-branch-select" className="row-between">
                            <span>Branch</span>
                            {ghBranchesLoading && <Loader2 size={11} className="streaming-pulse" />}
                          </label>
                          <select
                            id="github-branch-select"
                            className="select-control"
                            value={selectedGhBranch}
                            onChange={(e) => setSelectedGhBranch(e.target.value)}
                            disabled={busy || ghBranchesLoading}
                          >
                            {ghRepoBranches.length === 0 ? (
                              <option value={selectedRepo.defaultBranch}>
                                {selectedRepo.defaultBranch}
                              </option>
                            ) : (
                              ghRepoBranches.map((b) => (
                                <option key={b.name} value={b.name}>
                                  {b.name}
                                  {b.name === selectedRepo.defaultBranch ? ' (default)' : ''}
                                </option>
                              ))
                            )}
                          </select>
                        </div>

                        {!matchedLocalWorkspace && (
                          <div>
                            <button
                              type="button"
                              className="mcp-tools-toggle"
                              onClick={() => setShowClonePath((v) => !v)}
                            >
                              {showClonePath ? 'Hide clone folder' : 'Customize clone folder...'}
                            </button>
                            {showClonePath && (
                              <input
                                className="input-control input-sm mt-2"
                                placeholder={
                                  defaultCloneRoot
                                    ? `${defaultCloneRoot}/${selectedRepo.name}`
                                    : `~/local_code_repos/${selectedRepo.name}`
                                }
                                value={customCloneDir}
                                onChange={(e) => setCustomCloneDir(e.target.value)}
                              />
                            )}
                          </div>
                        )}

                        <div className="col-gap-6">
                          <button
                            type="button"
                            id="btn-use-github-repo"
                            className="btn btn-primary"
                            disabled={busy}
                            onClick={() => void handleUseGitHubRepo()}
                          >
                            {busy ? (
                              <Loader2 size={14} className="streaming-pulse" />
                            ) : matchedLocalWorkspace ? (
                              <FolderGit2 size={14} />
                            ) : (
                              <CloudDownload size={14} />
                            )}
                            {matchedLocalWorkspace
                              ? `Open & Use ${selectedGhBranch || selectedRepo.defaultBranch}`
                              : `Clone & Use (${selectedGhBranch || selectedRepo.defaultBranch})`}
                          </button>

                          {workspaceId && !status?.isRepo && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy}
                              onClick={() => void handleInitOrLinkCurrentFolder(true)}
                            >
                              <Link2 size={13} />
                              Link Current Folder to {selectedRepo.name}
                            </button>
                          )}
                        </div>

                        {selectedRepo.private && (
                          <div className="field-help field-help-inline">
                            <Lock size={11} />
                            Private repo — authenticated automatically with your GitHub login.
                          </div>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Active Workspace Git Status / Branch / Diff / Commit */}
            {!workspaceId ? null : !status?.isRepo ? (
              <div className="panel-block">
                <div className="panel-block-title">Current Folder Is Not a Git Repo</div>
                <p className="field-help">
                  Clone a GitHub repository above, link this folder to one of your repos, or initialize
                  a fresh local Git repository here.
                </p>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  onClick={() => void handleInitOrLinkCurrentFolder(false)}
                >
                  <GitBranch size={14} />
                  Initialize Local Git Repo (git init)
                </button>
              </div>
            ) : (
              <>
                <div className={`panel-block${autoPush ? ' autopush-on' : ''}`}>
                  <div className="panel-block-title">
                    <span className="row-inline">
                      <UploadCloud size={13} /> Always push to GitHub
                    </span>
                    {activeWs?.autoPush && <span className="badge emerald">On</span>}
                  </div>
                  <label className="checkbox-row-top">
                    <input
                      id="chk-auto-push"
                      type="checkbox"
                      checked={autoPush}
                      disabled={!status.remoteOwner}
                      onChange={(e) => setAutoPush(e.target.checked)}
                    />
                    <span>
                      Commit &amp; push every chat&apos;s changes to GitHub as soon as each turn ends (like Claude
                      Code / Antigravity on the web), so nothing is left only on this PC.
                    </span>
                  </label>
                  {!status.remoteOwner && (
                    <p className="field-help">Link this folder to a GitHub repository first (origin remote).</p>
                  )}
                  {autoPush && (
                    <>
                      <div className="field-group">
                        <label htmlFor="input-work-branch">Shared work branch (all chats)</label>
                        <input
                          id="input-work-branch"
                          className="input-control"
                          value={workBranch}
                          onChange={(e) => setWorkBranch(e.target.value)}
                          placeholder="work"
                        />
                        <p className="field-help">
                          Every chat in this folder works on this branch and pushes to it. <code>{defaultBase}</code>{' '}
                          is never pushed automatically; merge into it with a pull request when you&apos;re done.
                          Isolated worktree chats keep and push their own branch.
                        </p>
                      </div>
                      <label className="checkbox-row">
                        <input type="checkbox" checked={writeRules} onChange={(e) => setWriteRules(e.target.checked)} />
                        Write these branch rules into <code>AGENTS.md</code> (and link it from <code>CLAUDE.md</code>)
                      </label>
                    </>
                  )}
                  {(syncDirty || (autoPush && writeRules && !activeWs?.autoPush)) && (
                    <button
                      type="button"
                      id="btn-save-auto-push"
                      className="btn btn-primary self-start"
                      disabled={syncSaving || (autoPush && !workBranch.trim())}
                      onClick={() => void handleSaveGitSync()}
                    >
                      {syncSaving ? <Loader2 size={13} className="streaming-pulse" /> : <UploadCloud size={13} />}
                      {syncSaving ? 'Applying…' : autoPush ? 'Turn on & push now' : 'Save'}
                    </button>
                  )}
                  {activeWs?.autoPush && !syncDirty && autoPush && (
                    <button
                      type="button"
                      className="btn btn-secondary self-start"
                      disabled={syncSaving}
                      onClick={() => void handleSaveGitSync()}
                      title="Re-apply: switch to the work branch, refresh AGENTS.md rules (if checked), commit & push now"
                    >
                      {syncSaving ? <Loader2 size={13} className="streaming-pulse" /> : <RefreshCw size={13} />}
                      Sync now
                    </button>
                  )}
                  {syncSteps && syncSteps.length > 0 && (
                    <ul className="field-help gh-sync-steps">
                      {syncSteps.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="panel-block">
                  <div className="panel-block-title">
                    <span>Active Branch</span>
                    <div className="row-gap-6">
                      {status.remoteOwner && status.remoteRepo && (
                        <span className="badge">
                          {status.remoteOwner}/{status.remoteRepo}
                        </span>
                      )}
                      {status.remoteOwner && (
                        <button
                          type="button"
                          className="btn-icon btn-icon-xs"
                          title="Fetch remote branches from origin"
                          aria-label="Fetch remote branches from origin"
                          disabled={busy}
                          onClick={() => void handleFetchBranches()}
                        >
                          <CloudDownload size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                  <select
                    id="workspace-branch-select"
                    className="select-control"
                    value={status.branch ?? ''}
                    onChange={(e) => void handleSwitchBranch(e.target.value)}
                    disabled={busy || branches.length === 0}
                  >
                    {branches.length === 0 && (
                      <option value={status.branch ?? ''}>
                        {status.branch ?? 'main'} (unborn)
                      </option>
                    )}
                    {branches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                        {b.remote ? ' (remote)' : ''}
                      </option>
                    ))}
                  </select>
                  <div className="row-gap-6">
                    <input
                      className="input-control"
                      placeholder="feat/new-branch"
                      value={newBranch}
                      onChange={(e) => setNewBranch(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary shrink-0"
                      disabled={busy || !newBranch.trim()}
                      onClick={() => void handleCreateBranch()}
                    >
                      Create
                    </button>
                  </div>
                </div>

                <div className="panel-block">
                  <div className="panel-block-title">
                    <span>Working Tree</span>
                    <span className="badge">{status.files.length} changed</span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      title="Review this branch against the default branch, uncommitted changes included (read-only)"
                      onClick={() => onCodeReview({ kind: 'branch' }, `the branch ${status.branch ?? ''}`)}
                    >
                      Review branch
                    </button>
                  </div>
                  {status.clean ? (
                    <p className="field-help">Working tree is clean.</p>
                  ) : (
                    <div className="file-status-list">
                      {status.files.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          className={`file-status-row${selectedFile === f.path ? ' selected' : ''}`}
                          onClick={() => void handleSelectFile(f.path)}
                        >
                          <span className={`badge ${f.untracked ? 'emerald' : 'amber'}`}>
                            {f.untracked ? '?' : (f.indexStatus + f.workTreeStatus).trim()}
                          </span>
                          <span className="truncate">
                            {f.path}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  {fileDiff && <DiffViewer diff={fileDiff} />}
                </div>

                <div className="panel-block">
                  <div className="panel-block-title">
                    <span>Commit</span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy || status.clean}
                      onClick={() => void handleDraftCommit()}
                    >
                      <Sparkles size={12} />
                      AI Draft
                    </button>
                  </div>
                  <textarea
                    className="textarea-control"
                    rows={2}
                    placeholder="feat: describe your changes..."
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || status.clean || !commitMsg.trim()}
                    onClick={() => void handleCommit()}
                  >
                    <GitCommitHorizontal size={14} />
                    Stage All &amp; Commit
                  </button>
                </div>
              </>
            )}
          </>
        ) : !githubAuth.connected ? (
          <div className="panel-block">
            <div className="panel-block-title">Connect GitHub</div>
            <p className="field-help">
              Sign in with GitHub to pick repositories, push branches, generate PRs, and pull PR review
              comments directly into chat.
            </p>
            <button type="button" className="btn btn-primary" onClick={onOpenGitHubAuth}>
              Connect GitHub Account
            </button>
          </div>
        ) : !workspaceId || !status?.isRepo ? (
          <div className="panel-block">
            <div className="panel-block-title">Select a GitHub Repository First</div>
            <p className="field-help">
              Switch to the <strong>Git</strong> tab to pick or clone one of your GitHub repositories,
              then open Pull Requests right here.
            </p>
            <button type="button" className="btn btn-secondary" onClick={() => setTab('git')}>
              Choose Repository
            </button>
          </div>
        ) : (
          <>
            <div className="panel-block">
              <div className="panel-block-title">
                <span>Create Pull Request</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => void handleDraftPr()}
                >
                  <Sparkles size={12} />
                  AI Draft PR
                </button>
              </div>
              <div className="pr-item-meta">
                {status.branch ?? 'HEAD'} →{' '}
                <input
                  className="input-control input-pr-base"
                  value={prBase}
                  onChange={(e) => setPrBase(e.target.value)}
                />
              </div>
              <input
                className="input-control"
                placeholder="Pull request title"
                value={prTitle}
                onChange={(e) => setPrTitle(e.target.value)}
              />
              <textarea
                className="textarea-control"
                rows={5}
                placeholder="## Summary&#10;Describe changes..."
                value={prBody}
                onChange={(e) => setPrBody(e.target.value)}
              />
              <label className="checkbox-row-muted">
                <input
                  type="checkbox"
                  checked={prDraft}
                  onChange={(e) => setPrDraft(e.target.checked)}
                />
                Create as draft PR
              </label>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !prTitle.trim() || !status.remoteOwner}
                onClick={() => void handleCreatePr()}
              >
                <GitPullRequest size={14} />
                Push Branch &amp; Open PR
              </button>
            </div>

            <div className="panel-block">
              <div className="panel-block-title">
                <span>Open Pull Requests</span>
                <span className="badge">{prs.length}</span>
              </div>
              {prs.length === 0 ? (
                <p className="field-help">No open pull requests found for this remote.</p>
              ) : (
                prs.map((pr) => (
                  <div key={pr.number} className="pr-item">
                    <div className="pr-item-header">
                      <span>
                        #{pr.number} {pr.title}
                      </span>
                      <a
                        href={pr.htmlUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="btn-icon btn-icon-sm"
                        title="Open on GitHub"
                        aria-label={`Open PR #${pr.number} on GitHub`}
                      >
                        <ExternalLink size={12} />
                      </a>
                    </div>
                    <div className="pr-item-meta">
                      {pr.headRef} → {pr.baseRef} · @{pr.author}
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void handleImportComments(pr)}
                    >
                      <MessageSquarePlus size={12} />
                      Import Review Comments → Chat
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onCodeReview({ kind: 'pr', number: pr.number }, `PR #${pr.number}`)}
                    >
                      Review
                    </button>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
