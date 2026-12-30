import {
  assertNotGitOption,
  isFailedCheck,
  redactSecrets,
  runGit,
  type GitHubService,
  type GitService,
  type PrChecksStatus,
} from '@local-code/core';
import type { ChainHost, ChainPauseReason, JobChain } from './job-chains.js';

/**
 * Pull Request delivery of a finished job chain (`deliveryMode: 'pr'`): push the work, open or
 * update the PR with the chain and audit summary, and optionally wait for its CI checks.
 */

export type ChainDeliveryMode = 'branch' | 'pr';
export type ChainCiStatus = 'pending' | 'passed' | 'failed';

export interface ChainPrInput {
  chainId: string;
  title: string;
  /** Target branch; empty means the repo's default branch. */
  base?: string;
  draft: boolean;
  /** Markdown for the PR body (`buildPrSection`). */
  section: string;
}

export interface ChainPrResult {
  number: number;
  url: string;
  /** Commit of the pushed head branch: the one whose checks count. */
  headSha: string;
}

export interface CiTiming {
  intervalMs: number;
  /** Longest wait for the checks to finish. */
  timeoutMs: number;
  /** Longest wait for the first check to show up. */
  appearMs: number;
}

export const CI_TIMING: CiTiming = { intervalMs: 15_000, timeoutMs: 30 * 60_000, appearMs: 5 * 60_000 };

/** GitHub rejects longer PR bodies. */
const MAX_PR_BODY = 65_000;
/** Prefix of the branch pushed when the chain's commits are on the target or default branch. */
export const PR_BRANCH_PREFIX = 'agenticdeck-pr/';

export class ChainDeliveryError extends Error {
  constructor(
    message: string,
    readonly reason: 'error' | 'push_conflict' = 'error'
  ) {
    super(message);
  }
}

export function sanitizeDeliveryMode(raw: unknown): ChainDeliveryMode {
  return raw === 'pr' ? 'pr' : 'branch';
}

/** A branch name from the API or the database, or undefined when it can't be one. */
export function sanitizeBaseBranch(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const name = raw.trim();
  return name && name.length <= 200 && !name.startsWith('-') && !/[\s~^:?*[\\]|\.\./.test(name) ? name : undefined;
}

/** GitHub notifies every `@name` outside code; a zero-width space keeps the text without the mention. */
function quietMentions(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/@(?=[A-Za-z0-9])/g, '@\u200b')))
    .join('');
}

export function buildPrSection(chain: Pick<JobChain, 'title' | 'jobs'>, auditMarkdown: string): string {
  const line = (s: string) => s.replace(/\s+/g, ' ').trim();
  const lines = [
    `## AgenticDeck job chain: ${line(chain.title)}`,
    '',
    ...chain.jobs.map(
      (job, i) => `${i + 1}. ${line(job.title)}: ${job.status}${job.commitSha ? ` (${job.commitSha.slice(0, 7)})` : ''}`
    ),
  ];
  if (auditMarkdown.trim()) lines.push('', auditMarkdown.trim());
  return quietMentions(redactSecrets(lines.join('\n')));
}

/** Puts the chain's section in the body, replacing its earlier version and keeping the rest. */
export function mergePrBody(existing: string, chainId: string, section: string): string {
  const start = `<!-- agenticdeck-chain:${chainId} -->`;
  const end = `<!-- /agenticdeck-chain:${chainId} -->`;
  const from = existing.indexOf(start);
  const to = existing.indexOf(end);
  const found = from >= 0 && to > from;
  const before = found ? existing.slice(0, from) : existing.trim() ? `${existing.trimEnd()}\n\n` : '';
  const after = found ? existing.slice(to + end.length) : '';
  const room = Math.max(0, MAX_PR_BODY - before.length - after.length - start.length - end.length - 2);
  const cut = '\n\n_Summary shortened: it was too long for a Pull Request._';
  const body = section.length <= room ? section : `${section.slice(0, Math.max(0, room - cut.length))}${cut}`;
  return `${before}${start}\n${body}\n${end}${after}`;
}

/**
 * Pushes the checked-out commit for a PR into `base`, never forced and never to `base`, `main`,
 * `master` or the default branch: from one of those it goes to its own `agenticdeck-pr/…` branch.
 */
export async function pushChainBranch(
  git: GitService,
  repoDir: string,
  input: { chainId: string; base?: string; token?: string }
): Promise<{ head: string; base: string; headSha: string }> {
  const out = async (args: string[]) => (await runGit(args, { cwd: repoDir })).stdout.trim();
  const branch = await out(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') throw new ChainDeliveryError('The folder has no branch checked out (detached HEAD).');
  const defaultBranch = await git.getDefaultBaseBranch(repoDir);
  const base = assertNotGitOption(sanitizeBaseBranch(input.base) ?? defaultBranch, 'base branch');
  const reserved = [base, defaultBranch, 'main', 'master'];
  const head = reserved.includes(branch) ? `${PR_BRANCH_PREFIX}${input.chainId}` : branch;
  const headSha = await out(['rev-parse', 'HEAD']);

  try {
    await git.pushBranch(repoDir, `${headSha}:refs/heads/${head}`, { token: input.token, setUpstream: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/rejected|non-fast-forward|fetch first/i.test(message)) throw new ChainDeliveryError(`Push failed: ${message}`);
    // The remote branch moved on. Fine when it already contains this work (e.g. a fix made on GitHub).
    await git.fetchOrigin(repoDir, { token: input.token });
    const remoteRef = `refs/remotes/origin/${head}`;
    const contained = await out(['merge-base', '--is-ancestor', headSha, remoteRef]).then(
      () => true,
      () => false
    );
    if (!contained) {
      throw new ChainDeliveryError(
        `GitHub's ${head} has commits this computer doesn't have. Pull them, then Resume.`,
        'push_conflict'
      );
    }
    return { head, base, headSha: await out(['rev-parse', remoteRef]) };
  }
  return { head, base, headSha };
}

/** Creates the Pull Request, or updates the chain's section of the one already open. */
export async function upsertChainPr(
  github: GitHubService,
  token: string,
  remote: { owner: string; repo: string },
  branches: { head: string; base: string },
  input: ChainPrInput
): Promise<{ number: number; url: string }> {
  const { owner, repo } = remote;
  const existing = await github.findOpenPullRequest(token, owner, repo, branches.head, branches.base);
  const body = mergePrBody(existing?.body ?? '', input.chainId, input.section);
  const pr = existing
    ? await github.updatePullRequest(token, owner, repo, existing.number, { body })
    : await github.createPullRequest(token, owner, repo, {
        title: input.title,
        body,
        head: branches.head,
        base: branches.base,
        draft: input.draft,
      });
  return { number: pr.number, url: pr.htmlUrl };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

export type CiOutcome = { state: 'passed' } | { state: 'failed'; message: string } | { state: 'aborted' };

/**
 * Polls until the checks fail, pass twice in a row (a workflow can register late), or time out.
 * A failed request is retried at the next poll.
 */
export async function watchCiChecks(
  check: () => Promise<PrChecksStatus>,
  signal: AbortSignal,
  timing: CiTiming
): Promise<CiOutcome> {
  const startedAt = Date.now();
  let passes = 0;
  let last: PrChecksStatus | null = null;
  let lastError = '';
  const list = (checks: PrChecksStatus['checks']) =>
    checks.map((c) => `- ${c.name} (${c.conclusion ?? c.status})${c.url ? `: ${c.url}` : ''}`).join('\n');
  while (!signal.aborted) {
    try {
      last = await check();
      lastError = '';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (signal.aborted) break;
    if (!lastError && last) {
      if (last.state === 'failed') {
        return { state: 'failed', message: `CI checks failed:\n${list(last.checks.filter(isFailedCheck))}` };
      }
      passes = last.state === 'passed' ? passes + 1 : 0;
      if (passes >= 2) return { state: 'passed' };
    }
    const waited = Date.now() - startedAt;
    if (waited >= timing.appearMs && last && last.checks.length === 0) {
      return { state: 'failed', message: 'No CI checks appeared on the Pull Request.' };
    }
    if (waited >= timing.timeoutMs) {
      const unfinished = last?.checks.filter((c) => c.status !== 'completed') ?? [];
      return {
        state: 'failed',
        message: [
          `CI checks didn't finish within ${Math.round(timing.timeoutMs / 60_000)} minutes.`,
          ...(unfinished.length ? [list(unfinished)] : []),
          ...(lastError ? [`Last error: ${lastError}`] : []),
        ].join('\n'),
      };
    }
    await sleep(timing.intervalMs, signal);
  }
  return { state: 'aborted' };
}

export interface ChainDeliveryHooks {
  host: Pick<ChainHost, 'openChainPullRequest' | 'getPrChecksStatus'>;
  auditSummary(chainId: string): string;
  timing(): CiTiming;
  changed(chain: JobChain): void;
  complete(chain: JobChain): void;
  pause(chain: JobChain, reason: ChainPauseReason, message: string): void;
}

/** Runs deliveries in the background, at most one per chain; `stop` abandons one. */
export class ChainDeliveries {
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly hooks: ChainDeliveryHooks) {}

  /** Starts delivering a chain whose jobs are all over. Nothing happens while one is under way. */
  start(chain: JobChain): void {
    if (this.active.has(chain.id)) return;
    const controller = new AbortController();
    this.active.set(chain.id, controller);
    chain.status = 'running';
    chain.waitingForChat = false;
    delete chain.ciStatus;
    this.hooks.changed(chain);
    void this.deliver(chain, controller.signal)
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const reason = err instanceof ChainDeliveryError ? err.reason : 'error';
        const message = err instanceof Error ? err.message : String(err);
        this.hooks.pause(chain, reason, `Pull Request delivery failed: ${redactSecrets(message).slice(0, 1000)}`);
      })
      .finally(() => {
        if (this.active.get(chain.id) === controller) this.active.delete(chain.id);
      });
  }

  stop(chainId: string): void {
    this.active.get(chainId)?.abort();
    this.active.delete(chainId);
  }

  stopAll(): void {
    for (const id of [...this.active.keys()]) this.stop(id);
  }

  private async deliver(chain: JobChain, signal: AbortSignal): Promise<void> {
    const { host } = this.hooks;
    if (!host.openChainPullRequest) throw new ChainDeliveryError('Pull Requests are not available here.');
    const pr = await host.openChainPullRequest(chain.workspaceId, {
      chainId: chain.id,
      title: chain.title,
      base: chain.prBaseBranch,
      draft: chain.prDraft === true,
      section: buildPrSection(chain, this.hooks.auditSummary(chain.id)),
    });
    if (signal.aborted) return;
    chain.prNumber = pr.number;
    chain.prUrl = pr.url;
    if (!chain.waitForCiChecks) return this.hooks.complete(chain);

    const getStatus = host.getPrChecksStatus?.bind(host);
    if (!getStatus) throw new ChainDeliveryError('CI checks are not available here.');
    chain.ciStatus = 'pending';
    this.hooks.changed(chain);
    const outcome = await watchCiChecks(() => getStatus(chain.workspaceId, pr.headSha), signal, this.hooks.timing());
    if (outcome.state === 'aborted' || signal.aborted) return;
    chain.ciStatus = outcome.state;
    if (outcome.state === 'passed') return this.hooks.complete(chain);
    this.hooks.pause(chain, 'ci_failed', `${outcome.message}\nPull Request: ${pr.url}`);
  }
}
