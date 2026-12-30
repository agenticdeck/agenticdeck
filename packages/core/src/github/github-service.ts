import { parseGitHubRemote, runGit } from '../git/git-service.js';
import { readGhToken } from './gh-setup.js';
import { RefreshTokenRejectedError, type GitHubRenewal, type RenewedGitHubToken } from './github-login.js';
import { mapCheckRun, mapCommitStatus, summarizeChecks } from './pr-checks.js';
import type {
  CreatePullRequestInput,
  GitHubDeviceCode,
  GitHubUser,
  PrCheck,
  PrChecksStatus,
  PullRequestComment,
  PullRequestInfo,
} from '../types/index.js';

export interface GitHubServiceOptions {
  oauthBaseUrl?: string;
  apiBaseUrl?: string;
  /** Token used when a call gets none (default: gh's sign-in). */
  fallbackToken?: () => Promise<string | null>;
}

export interface CreatedPullRequest {
  owner: string;
  repo: string;
  head: string;
  pr: PullRequestInfo;
}

export type DevicePollStatus =
  | { status: 'authorized'; accessToken: string; tokenType: string; scope: string; renewal?: GitHubRenewal }
  | { status: 'pending'; interval?: number }
  | { status: 'expired' | 'denied'; error: string };

/**
 * GitHub OAuth Device Flow (RFC 8628) + REST API client for Pull Requests.
 * Requires no hosted backend or client secret — only a GitHub OAuth App Client ID
 * with Device Flow enabled.
 */
export class GitHubService {
  private readonly oauthBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly fallbackToken: () => Promise<string | null>;
  private readonly prListeners = new Set<(created: CreatedPullRequest) => void>();

  constructor(options: GitHubServiceOptions = {}) {
    this.oauthBaseUrl = (options.oauthBaseUrl ?? 'https://github.com').replace(/\/+$/, '');
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.fallbackToken = options.fallbackToken ?? (() => readGhToken());
  }

  async startDeviceFlow(clientId: string, scope = 'repo read:org read:user workflow'): Promise<GitHubDeviceCode> {
    const cleanId = clientId.trim();
    if (!cleanId) {
      throw new Error(
        'GitHub OAuth Client ID is not configured. Add it in Settings or LOCAL_CODE_GITHUB_CLIENT_ID.'
      );
    }

    const res = await fetch(`${this.oauthBaseUrl}/login/device/code`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: cleanId,
        scope,
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to start GitHub Device Flow (${res.status}): ${txt}`);
    }

    const data = (await res.json()) as Record<string, unknown>;
    if (typeof data.error === 'string') {
      throw new Error(
        `GitHub Device Flow error: ${data.error_description ?? data.error}`
      );
    }

    return {
      deviceCode: String(data.device_code),
      userCode: String(data.user_code),
      verificationUri: String(data.verification_uri ?? 'https://github.com/login/device'),
      expiresIn: Number(data.expires_in ?? 900),
      interval: Number(data.interval ?? 5),
    };
  }

  async pollDeviceFlow(clientId: string, deviceCode: string): Promise<DevicePollStatus> {
    const res = await fetch(`${this.oauthBaseUrl}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId.trim(),
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`GitHub OAuth poll failed (${res.status}): ${txt}`);
    }

    const data = (await res.json()) as Record<string, unknown>;
    if (typeof data.access_token === 'string' && data.access_token) {
      return {
        status: 'authorized',
        accessToken: data.access_token,
        tokenType: String(data.token_type ?? 'bearer'),
        scope: String(data.scope ?? ''),
        // Only OAuth apps with expiring tokens send these
        ...(typeof data.refresh_token === 'string' && data.refresh_token && Number(data.expires_in) > 0
          ? {
              renewal: {
                clientId: clientId.trim(),
                refreshToken: data.refresh_token,
                expiresAt: Date.now() + Number(data.expires_in) * 1000,
              },
            }
          : {}),
      };
    }

    const err = String(data.error ?? '');
    if (err === 'authorization_pending') {
      return { status: 'pending' };
    }
    if (err === 'slow_down') {
      return { status: 'pending', interval: Number(data.interval ?? 10) };
    }
    if (err === 'expired_token') {
      return { status: 'expired', error: 'The device code expired. Please start sign-in again.' };
    }
    if (err === 'access_denied') {
      return { status: 'denied', error: 'Authorization was cancelled by the user.' };
    }

    throw new Error(`GitHub OAuth error: ${String(data.error_description ?? err ?? 'Unknown error')}`);
  }

  /** Renews an expiring device-flow token (no client secret needed). The old tokens stop working. */
  async refreshAccessToken(clientId: string, refreshToken: string): Promise<RenewedGitHubToken> {
    const res = await fetch(`${this.oauthBaseUrl}/login/oauth/access_token`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (data.error === 'bad_refresh_token') {
      throw new RefreshTokenRejectedError('The GitHub sign-in expired. Please sign in again.');
    }
    if (!res.ok || typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string') {
      throw new Error(`GitHub token renewal failed (${res.status}): ${String(data.error ?? 'unexpected answer')}`);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: Number(data.expires_in) || 28_800,
    };
  }

  private apiHeaders(token: string): Record<string, string> {
    return {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'local_code/0.1.0',
      'Content-Type': 'application/json',
    };
  }

  async getViewer(token: string): Promise<GitHubUser> {
    const res = await fetch(`${this.apiBaseUrl}/user`, {
      headers: this.apiHeaders(token),
    });
    if (!res.ok) {
      throw new Error(`GitHub authentication check failed (${res.status})`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    return {
      id: typeof data.id === 'number' ? data.id : undefined,
      login: String(data.login),
      name: typeof data.name === 'string' ? data.name : null,
      avatarUrl: String(data.avatar_url ?? ''),
      htmlUrl: String(data.html_url ?? ''),
    };
  }

  async listRepos(token: string, perPage = 100): Promise<import('../types/index.js').GitHubRepoInfo[]> {
    const res = await fetch(
      `${this.apiBaseUrl}/user/repos?sort=pushed&direction=desc&per_page=${Math.min(100, Math.max(1, perPage))}&affiliation=owner,collaborator,organization_member`,
      { headers: this.apiHeaders(token) }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to list GitHub repositories (${res.status}): ${txt}`);
    }
    const items = (await res.json()) as Array<Record<string, unknown>>;
    return items.map((r) => {
      const ownerObj = (r.owner as Record<string, unknown> | undefined) ?? {};
      return {
        id: Number(r.id),
        name: String(r.name ?? ''),
        fullName: String(r.full_name ?? ''),
        owner: String(ownerObj.login ?? ''),
        private: Boolean(r.private),
        defaultBranch: String(r.default_branch ?? 'main'),
        cloneUrl: String(r.clone_url ?? ''),
        htmlUrl: String(r.html_url ?? ''),
        description: typeof r.description === 'string' ? r.description : null,
        updatedAt: String(r.pushed_at ?? r.updated_at ?? ''),
      };
    });
  }

  async listRepoBranches(
    token: string,
    owner: string,
    repo: string
  ): Promise<Array<{ name: string; protected: boolean }>> {
    const res = await fetch(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
      { headers: this.apiHeaders(token) }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to list branches for ${owner}/${repo} (${res.status}): ${txt}`);
    }
    const items = (await res.json()) as Array<Record<string, unknown>>;
    return items.map((b) => ({
      name: String(b.name ?? ''),
      protected: Boolean(b.protected),
    }));
  }

  async listPullRequests(
    token: string,
    owner: string,
    repo: string,
    state: 'open' | 'closed' | 'all' = 'open'
  ): Promise<PullRequestInfo[]> {
    const res = await fetch(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}&per_page=20`,
      { headers: this.apiHeaders(token) }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to list pull requests (${res.status}): ${txt}`);
    }
    const items = (await res.json()) as Array<Record<string, unknown>>;
    return items.map((pr) => this.mapPullRequest(pr));
  }

  /** Called for every PR AgenticDeck creates (Git panel or the `github_pr` tool). */
  onPullRequestCreated(listener: (created: CreatedPullRequest) => void): () => void {
    this.prListeners.add(listener);
    return () => this.prListeners.delete(listener);
  }

  async createPullRequest(
    token: string,
    owner: string,
    repo: string,
    input: CreatePullRequestInput
  ): Promise<PullRequestInfo> {
    const res = await fetch(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      {
        method: 'POST',
        headers: this.apiHeaders(token),
        body: JSON.stringify({
          title: input.title,
          body: input.body,
          head: input.head,
          base: input.base,
          draft: Boolean(input.draft),
        }),
      }
    );

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to create pull request (${res.status}): ${txt}`);
    }

    const created = this.mapPullRequest((await res.json()) as Record<string, unknown>);
    for (const listener of this.prListeners) {
      try {
        listener({ owner, repo, head: input.head, pr: created });
      } catch {
        // A listener never fails the creation
      }
    }
    return created;
  }

  async getPullRequestComments(
    token: string,
    owner: string,
    repo: string,
    prNumber: number
  ): Promise<PullRequestComment[]> {
    const base = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const [issueRes, reviewRes] = await Promise.all([
      fetch(`${base}/issues/${prNumber}/comments?per_page=50`, {
        headers: this.apiHeaders(token),
      }),
      fetch(`${base}/pulls/${prNumber}/comments?per_page=50`, {
        headers: this.apiHeaders(token),
      }),
    ]);

    if (!issueRes.ok || !reviewRes.ok) {
      throw new Error(
        `Failed to fetch PR #${prNumber} comments (${issueRes.status}/${reviewRes.status})`
      );
    }

    const issueComments = (await issueRes.json()) as Array<Record<string, unknown>>;
    const reviewComments = (await reviewRes.json()) as Array<Record<string, unknown>>;

    const combined: PullRequestComment[] = [
      ...issueComments.map((c) => ({
        id: Number(c.id),
        kind: 'issue' as const,
        author: String((c.user as Record<string, unknown> | undefined)?.login ?? 'unknown'),
        body: String(c.body ?? ''),
        createdAt: String(c.created_at ?? ''),
        htmlUrl: String(c.html_url ?? ''),
      })),
      ...reviewComments.map((c) => ({
        id: Number(c.id),
        kind: 'review' as const,
        author: String((c.user as Record<string, unknown> | undefined)?.login ?? 'unknown'),
        body: String(c.body ?? ''),
        path: typeof c.path === 'string' ? c.path : undefined,
        line: typeof c.line === 'number' ? c.line : typeof c.original_line === 'number' ? c.original_line : null,
        createdAt: String(c.created_at ?? ''),
        htmlUrl: String(c.html_url ?? ''),
      })),
    ];

    combined.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return combined;
  }

  /** The open Pull Request from `head` (a branch of the same repo) into `base`, if any. */
  async findOpenPullRequest(
    token: string,
    owner: string,
    repo: string,
    head: string,
    base: string
  ): Promise<PullRequestInfo | null> {
    const query = `state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}`;
    const items = await this.getJson<Array<Record<string, unknown>>>(token, owner, repo, `pulls?${query}`);
    return items[0] ? this.mapPullRequest(items[0]) : null;
  }

  async updatePullRequest(
    token: string,
    owner: string,
    repo: string,
    prNumber: number,
    patch: { title?: string; body?: string }
  ): Promise<PullRequestInfo> {
    const res = await fetch(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
      { method: 'PATCH', headers: this.apiHeaders(token), body: JSON.stringify(patch), signal: AbortSignal.timeout(30_000) }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Failed to update pull request #${prNumber} (${res.status}): ${txt}`);
    }
    return this.mapPullRequest((await res.json()) as Record<string, unknown>);
  }

  /**
   * CI state of a Pull Request (number) or of a branch or commit (string) of the repo in `repoDir`:
   * check runs and legacy commit statuses together. `token`: omitted uses gh's sign-in; null means
   * signed out.
   */
  async getPrChecksStatus(
    repoDir: string,
    prNumberOrBranch: number | string,
    options: { token?: string | null } = {}
  ): Promise<PrChecksStatus> {
    const token = options.token === undefined ? await this.fallbackToken() : options.token;
    if (!token) throw new Error('Not connected to GitHub.');
    const { stdout } = await runGit(['remote', 'get-url', 'origin'], { cwd: repoDir });
    const remote = parseGitHubRemote(stdout.trim());
    if (!remote) throw new Error('No GitHub origin remote configured.');
    const { owner, repo } = remote;

    let ref = String(prNumberOrBranch);
    if (typeof prNumberOrBranch === 'number') {
      const pr = await this.getJson<{ head?: { sha?: string } }>(token, owner, repo, `pulls/${prNumberOrBranch}`);
      if (!pr.head?.sha) throw new Error(`Pull request #${prNumberOrBranch} has no head commit.`);
      ref = pr.head.sha;
    }

    const commit = `commits/${encodeURIComponent(ref)}`;
    const checks: PrCheck[] = [];
    // Both lists are paged; 5 pages is 500 entries each
    for (let page = 1; page <= 5; page++) {
      const data = await this.getJson<{ total_count?: number; check_runs?: Array<Record<string, unknown>> }>(
        token, owner, repo, `${commit}/check-runs?per_page=100&page=${page}`
      );
      checks.push(...(data.check_runs ?? []).map(mapCheckRun));
      if ((data.check_runs?.length ?? 0) < 100) break;
    }
    for (let page = 1; page <= 5; page++) {
      const data = await this.getJson<{ statuses?: Array<Record<string, unknown>> }>(
        token, owner, repo, `${commit}/status?per_page=100&page=${page}`
      );
      checks.push(...(data.statuses ?? []).map(mapCommitStatus));
      if ((data.statuses?.length ?? 0) < 100) break;
    }
    return summarizeChecks(checks);
  }

  private async getJson<T>(token: string, owner: string, repo: string, rest: string): Promise<T> {
    const res = await fetch(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${rest}`,
      { headers: this.apiHeaders(token), signal: AbortSignal.timeout(30_000) }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`GitHub request failed (${res.status}) for ${owner}/${repo}/${rest.split('?')[0]}: ${txt.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  private mapPullRequest(pr: Record<string, unknown>): PullRequestInfo {
    const head = (pr.head as Record<string, unknown> | undefined) ?? {};
    const base = (pr.base as Record<string, unknown> | undefined) ?? {};
    const user = (pr.user as Record<string, unknown> | undefined) ?? {};
    return {
      number: Number(pr.number),
      title: String(pr.title ?? ''),
      body: String(pr.body ?? ''),
      state: String(pr.state ?? 'open'),
      draft: Boolean(pr.draft),
      htmlUrl: String(pr.html_url ?? ''),
      headRef: String(head.ref ?? ''),
      baseRef: String(base.ref ?? ''),
      author: String(user.login ?? 'unknown'),
      createdAt: String(pr.created_at ?? ''),
      updatedAt: String(pr.updated_at ?? ''),
    };
  }
}
