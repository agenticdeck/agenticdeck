/**
 * Code review: starts a read-only turn in a new chat over a branch, PR or turn diff,
 * reads its findings, posts them to the PR, sends them back to be fixed, and runs
 * the optional per-workspace auto-review and the opt-in "Fix and re-review" loop.
 */
import crypto from 'node:crypto';
import {
  MAX_REVIEW_ROUNDS,
  REVIEW_LOCAL_DIFF_LIMIT,
  branchDiff,
  buildPrReviewPayload,
  buildReviewPrompt,
  capDiff,
  capRequirements,
  chainRequirements,
  findBranchPr,
  fixFindingsPrompt,
  getPrDiff,
  getPrInfo,
  impactLimit,
  isBlockingFinding,
  isSameFinding,
  loadRepoInstructions,
  parseReviewFindings,
  postPrReview,
  requirementsLimit,
  reviewImpact,
  runGh,
  runGit,
  turnDiff,
  type ApprovalMode,
  type CreatedPullRequest,
  type GhRunner,
  type MessageAttachment,
  type ReviewFinding,
  type ReviewLoop,
  type ReviewLoopEnd,
  type ReviewTarget,
  type Session,
  type SessionBackend,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { isLimitReply, isQuotaError, resetFromError, type JobChain, type TurnSettled } from './job-chains.js';
import type { SessionManager } from './session-manager.js';

export class ReviewError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 404 | 409 = 400
  ) {
    super(message);
    this.name = 'ReviewError';
  }
}

export interface ReviewAgent {
  backend: SessionBackend;
  model?: string | null;
  effort?: Session['thinkingMode'] | null;
}

export interface AutoReviewSettings extends ReviewAgent {
  onPr: boolean;
  onChain: boolean;
}

export interface StoredReview {
  workspaceId: string;
  target: ReviewTarget;
  label: string;
  /** The chat whose work was reviewed (turn and worktree reviews): "Fix these" goes there. */
  sourceSessionId: string | null;
  turnId: string;
  /** The PR's head branch. */
  prBranch?: string;
  diff: string;
  postedAt?: number;
  postedUrl?: string | null;
  /** The "Fix and re-review" loop this review is a round of. */
  loopId?: string;
}

export interface ReviewResult extends StoredReview {
  sessionId: string;
  running: boolean;
  findings: ReviewFinding[];
  error: string | null;
}

export interface StartReviewInput extends ReviewAgent {
  target: ReviewTarget;
  sourceSessionId?: string | null;
  /**
   * What was asked for (branch and PR reviews). A turn review always uses the user's own message
   * of that turn. Never fill this with an agent's reply or summary.
   */
  requirements?: string | null;
  /** Fix critical and major findings and review again, up to `MAX_REVIEW_ROUNDS` reviews. */
  fixLoop?: boolean;
  /** Approval mode of the chat created for the fixes (when no reviewed chat takes them). */
  fixApprovalMode?: ApprovalMode;
}

/** How a loop's turn ended, from its last event. */
type TurnEnd = { status: 'completed' | 'aborted' | 'max_steps' } | { error: string };

/** A loop at work. Kept in memory only: after a restart the stored loop is ended, not continued. */
interface LoopRun {
  loop: ReviewLoop;
  input: StartReviewInput;
  /** Folder the loop reviews and fixes; one loop at a time per folder. */
  cwd: string;
  /** Branch that must stay checked out, so a fix never lands elsewhere. */
  branch: string;
  /** For a PR: its base. The local branch is reviewed, because fixes may not be pushed. */
  prBase?: { ref: string; title: string };
  requirements: string | null;
  /** Hash of the diff reviewed last. */
  diffHash: string | null;
  /** Critical and major findings of the earlier rounds. */
  seen: ReviewFinding[];
  /** The chat whose turn the loop runs now, and that turn once it has started. */
  sessionId: string | null;
  turnId: string | null;
  ends: Map<string, TurnEnd>;
  settled: Map<string, TurnSettled['push']>;
  wake: (() => void) | null;
}

/** Ends a loop with a reason other than `error`. */
class LoopEnded extends Error {
  constructor(
    readonly reason: ReviewLoopEnd,
    message: string
  ) {
    super(message);
  }
}

/** A finished turn whose reply is only the agent's usage-limit notice (not a fix that mentions limits). */
function isUsageNotice(reply: string): boolean {
  return (
    !reply.includes('"findings"') &&
    isLimitReply(reply) &&
    (resetFromError(reply) !== null || /you.ve hit your|(usage )?limit reached/i.test(reply))
  );
}

const DEFAULT_AUTO_REVIEW: AutoReviewSettings = { onPr: false, onChain: false, backend: 'claude-code', model: null, effort: null };
const BACKENDS: SessionBackend[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'];
const APPROVAL_MODES: ApprovalMode[] = ['ask', 'auto-edit', 'auto-all'];

const reviewKey = (sessionId: string) => `review:${sessionId}`;
const loopKey = (id: string) => `reviewLoop:${id}`;
const autoKey = (workspaceId: string) => `autoReview:${workspaceId}`;

export class CodeReviewService {
  /** `gh` runner; replaced in tests. */
  gh: GhRunner = runGh;
  /** Chains already reviewed (or done before this start). */
  private readonly reviewedChains = new Set<string>();
  /** "Fix and re-review" loops at work. */
  private readonly runs = new Map<string, LoopRun>();

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly sessions: SessionManager
  ) {
    for (const chain of sessions.chains.list()) {
      if (chain.status === 'done') this.reviewedChains.add(chain.id);
    }
    sessions.chains.subscribe((event) => {
      if (event.type === 'job_chain_deleted') return;
      const { chain } = event;
      if (chain.status !== 'done' || this.reviewedChains.has(chain.id)) return;
      this.reviewedChains.add(chain.id);
      void this.onChainDone(chain);
    });
    sessions.github.onPullRequestCreated((created) => void this.onPrCreated(created));
    this.endInterruptedLoops();
    sessions.subscribe((event) => {
      if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
      for (const run of this.runs.values()) {
        if (run.sessionId !== event.sessionId) continue;
        run.ends.set(event.turnId, event.type === 'turn_error' ? { error: event.error } : { status: event.status });
      }
    });
    sessions.onTurnSettled((s) => {
      for (const run of this.runs.values()) {
        if (run.sessionId !== s.sessionId) continue;
        run.settled.set(s.turnId, s.push);
        run.wake?.();
      }
    });
  }

  getAutoReview(workspaceId: string): AutoReviewSettings {
    return { ...DEFAULT_AUTO_REVIEW, ...this.db.getMeta<AutoReviewSettings>(autoKey(workspaceId)) };
  }

  setAutoReview(workspaceId: string, input: Partial<AutoReviewSettings>): AutoReviewSettings {
    const merged = { ...this.getAutoReview(workspaceId), ...input };
    const next: AutoReviewSettings = {
      onPr: merged.onPr === true,
      onChain: merged.onChain === true,
      backend: BACKENDS.includes(merged.backend) ? merged.backend : DEFAULT_AUTO_REVIEW.backend,
      model: merged.model?.trim() || null,
      effort: merged.effort || null,
    };
    this.db.setMeta(autoKey(workspaceId), next);
    return next;
  }

  private async githubRepo(workspace: Workspace): Promise<{ owner: string; repo: string; token: string | null }> {
    const remote = await this.sessions.git.getRemoteRepo(workspace.path);
    if (!remote) throw new ReviewError('No GitHub origin remote configured.');
    const token = await this.sessions.credentials.getGitHubToken().catch(() => null);
    return { owner: remote.owner, repo: remote.repo, token };
  }

  /** The reviewed chat (turn and worktree reviews) and the folder the review is about. */
  private place(workspace: Workspace, input: StartReviewInput): { source: Session | null; cwd: string } {
    const { target } = input;
    const sourceId = target.kind === 'turn' ? target.sessionId : input.sourceSessionId;
    const source = sourceId ? this.db.getSession(sourceId) : null;
    if (sourceId && source?.workspaceId !== workspace.id) throw new ReviewError('Source chat not found.', 404);
    return { source, cwd: source?.worktreePath || workspace.path };
  }

  private async collect(
    workspace: Workspace,
    input: StartReviewInput,
    run?: LoopRun
  ): Promise<{ cwd: string; label: string; diff: string; source: Session | null; prBranch?: string; note?: string }> {
    const { target } = input;
    const { source, cwd } = this.place(workspace, input);

    if (target.kind === 'pr' && run?.prBase) {
      const { ref, title } = run.prBase;
      const { diff } = await branchDiff(cwd, { branch: run.branch, base: ref });
      const label = `PR #${target.number} "${title}" (${run.branch} into ${ref})`;
      return { cwd, source, label, diff, prBranch: run.branch };
    }
    if (target.kind === 'pr') {
      if (!Number.isInteger(target.number) || target.number <= 0) throw new ReviewError('Invalid pull request number.');
      const { token, ...repo } = await this.githubRepo(workspace);
      const info = await getPrInfo(this.gh, repo, target.number, token);
      return {
        cwd,
        source: null,
        label: `PR #${target.number} "${info.title}" (${info.headRef} into ${info.baseRef})`,
        diff: await getPrDiff(this.gh, repo, target.number, token),
        prBranch: info.headRef,
        note: `The local checkout may not be on the PR's branch (${info.headRef}): trust the diff where the files differ.`,
      };
    }
    if (!(await this.sessions.git.isGitRepo(cwd))) throw new ReviewError('This folder is not a git repository.');
    if (target.kind === 'turn') {
      const checkpoint = this.db.getCheckpoint(target.checkpointId);
      if (!source || checkpoint?.sessionId !== source.id) throw new ReviewError('Checkpoint not found.', 404);
      if (this.sessions.isRunning(source.id)) throw new ReviewError('Wait for the turn to finish before reviewing it.', 409);
      return {
        cwd,
        source,
        label: `the changes of a turn in the chat "${source.title}"`,
        diff: await turnDiff(cwd, checkpoint.commitSha),
      };
    }
    const result = await branchDiff(cwd, target);
    return { cwd, source, label: `branch ${result.branch} against ${result.base}`, diff: result.diff };
  }

  /** The user's own words the review is checked against; never an agent's reply. */
  private requirementsFor(input: StartReviewInput): string | null {
    const { target } = input;
    const limit = requirementsLimit(input.backend);
    if (target.kind !== 'turn') {
      return typeof input.requirements === 'string' ? capRequirements(input.requirements, limit) : null;
    }
    const checkpoint = this.db.getCheckpoint(target.checkpointId);
    const text = this.db
      .listMessages(target.sessionId, true)
      .filter((m) => m.role === 'user' && m.turnId === checkpoint?.turnId)
      .map((m) => m.content)
      .join('\n\n');
    return capRequirements(text, limit);
  }

  async start(workspaceId: string, input: StartReviewInput): Promise<Session> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ReviewError('Workspace not found.', 404);
    if (!BACKENDS.includes(input.backend)) throw new ReviewError('Unknown agent.');
    if (input.fixLoop === true) return this.startLoop(workspace, input);
    return (await this.launch(workspace, input)).session;
  }

  private createChat(workspaceId: string, agent: ReviewAgent, title: string, approvalMode: ApprovalMode): Session {
    const model = agent.model?.trim() || null;
    const created = this.db.createSession({
      id: `sess_${crypto.randomUUID().slice(0, 10)}`,
      workspaceId,
      title: title.slice(0, 60),
      backend: agent.backend,
      approvalMode,
      modelId: agent.backend === 'lmstudio' ? model : null,
    });
    const modelField = {
      lmstudio: null,
      'claude-code': 'claudeModel',
      antigravity: 'antigravityModel',
      codex: 'codexModel',
    }[agent.backend];
    this.db.updateSession(created.id, {
      ...(modelField && model ? { [modelField]: model } : {}),
      ...(agent.effort ? { thinkingMode: agent.effort } : {}),
    });
    return created;
  }

  /** Starts one review: always a read-only turn in a new chat, also for each round of a loop. */
  private async launch(
    workspace: Workspace,
    input: StartReviewInput,
    run?: LoopRun
  ): Promise<{ session: Session; turnId: string }> {
    const { cwd, label, diff, source, prBranch, note } = await this.collect(workspace, input, run);
    if (!diff.trim()) throw new ReviewError('There are no changes to review.');
    if (run) {
      const hash = crypto.createHash('sha256').update(diff).digest('hex');
      if (hash === run.diffHash) {
        throw new LoopEnded('no_changes', "The fix turn didn't change the reviewed code. Its chat says why.");
      }
      run.diffHash = hash;
      if (!run.loop.label) run.loop.label = label;
    }
    const requirements = run ? run.requirements : this.requirementsFor(input);

    const round = run ? ` (round ${run.loop.round})` : '';
    const created = this.createChat(workspace.id, input, `Review${round}: ${label}`, 'ask');

    const capped = capDiff(diff, input.backend === 'lmstudio' ? REVIEW_LOCAL_DIFF_LIMIT : undefined);
    // `agy` takes the prompt as a command-line argument, too short for a diff
    const attachDiff = input.backend === 'antigravity';
    const attachments: MessageAttachment[] = attachDiff
      ? [
          {
            id: `att_${crypto.randomUUID().slice(0, 8)}`,
            name: 'review.diff',
            mimeType: 'text/plain',
            size: Buffer.byteLength(capped),
            kind: 'file',
            data: Buffer.from(capped).toString('base64'),
          },
        ]
      : [];

    try {
      const rules = await loadRepoInstructions(cwd).catch(() => null);
      const impact = await reviewImpact(cwd, diff, impactLimit(input.backend));
      this.sessions.announce({ type: 'review_started', sessionId: created.id, turnId: '', workspaceId: workspace.id });
      if (run) {
        this.assertActive(run);
        run.sessionId = created.id;
      }
      const { turnId } = await this.sessions.startTurn(created.id, `Code review of ${label}`, undefined, attachments, {
        readOnly: true,
        cwd,
        modelNote: buildReviewPrompt({ label, diff: capped, rules, requirements, note, impact, diffAttached: attachDiff }),
      });
      const review: StoredReview = {
        workspaceId: workspace.id,
        target: input.target,
        label,
        sourceSessionId: source?.id ?? null,
        turnId,
        prBranch,
        diff: capDiff(diff),
        ...(run ? { loopId: run.loop.id } : {}),
      };
      this.db.setMeta(reviewKey(created.id), review);
      return { session: this.db.getSession(created.id)!, turnId };
    } catch (err) {
      this.db.deleteSession(created.id);
      throw err;
    }
  }

  private require(sessionId: string): StoredReview {
    const review = this.db.getMeta<StoredReview>(reviewKey(sessionId));
    if (!review || !this.db.getSession(sessionId)) throw new ReviewError('This chat is not a code review.', 404);
    return review;
  }

  get(sessionId: string): ReviewResult {
    const review = this.require(sessionId);
    const running = this.sessions.isRunning(sessionId);
    const parsed = running
      ? { findings: [], error: null }
      : parseReviewFindings(this.replyOf(sessionId, review.turnId));
    return { ...review, sessionId, running, findings: parsed.findings, error: parsed.error };
  }

  private replyOf(sessionId: string, turnId: string): string {
    return this.db
      .listMessages(sessionId, true)
      .filter((m) => m.turnId === turnId && m.role === 'assistant')
      .map((m) => m.content)
      .join('\n\n');
  }

  private selected(result: ReviewResult, indexes?: number[]): ReviewFinding[] {
    if (result.running) throw new ReviewError('The review is still running.', 409);
    const findings = indexes?.length ? result.findings.filter((_, i) => indexes.includes(i)) : result.findings;
    if (findings.length === 0) throw new ReviewError('There are no findings.');
    return findings;
  }

  /** Posts the findings as one PR review (inline comments where the line is in the diff). */
  async post(sessionId: string, indexes?: number[]): Promise<{ number: number; url: string | null; comments: number }> {
    const result = this.get(sessionId);
    const findings = this.selected(result, indexes);
    const workspace = this.db.getWorkspace(result.workspaceId);
    if (!workspace) throw new ReviewError('Workspace not found.', 404);
    if (result.target.kind === 'turn') throw new ReviewError('A turn review has no pull request to post to.');
    const { token, ...repo } = await this.githubRepo(workspace);
    let number: number | null = result.target.kind === 'pr' ? result.target.number : null;
    if (result.target.kind === 'branch') {
      const source = result.sourceSessionId ? this.db.getSession(result.sourceSessionId) : null;
      const branch =
        result.target.branch ??
        (await this.sessions.git.getStatus(source?.worktreePath || workspace.path)).branch;
      number = branch ? await findBranchPr(this.gh, repo, branch, token) : null;
      if (!number) throw new ReviewError(`Branch ${branch ?? '?'} has no open pull request.`);
    }
    const info = await getPrInfo(this.gh, repo, number!, token);
    // Inline comments must sit on lines of the PR's own diff, not of the local one
    const diff = await getPrDiff(this.gh, repo, number!, token);
    const payload = buildPrReviewPayload(findings, diff, info.headSha);
    const url = await postPrReview(this.gh, repo, number!, payload, token);
    const stored = this.require(sessionId);
    this.db.setMeta(reviewKey(sessionId), { ...stored, postedAt: Date.now(), postedUrl: url });
    return { number: number!, url, comments: payload.comments.length };
  }

  /** Starts a normal turn with the findings, in the reviewed chat when there is one. */
  async fix(sessionId: string, indexes?: number[]): Promise<{ sessionId: string }> {
    const result = this.get(sessionId);
    if (result.loopId && this.runs.has(result.loopId)) {
      throw new ReviewError('Fix and re-review is still working on these findings. Stop it first.', 409);
    }
    const findings = this.selected(result, indexes);
    const target =
      result.sourceSessionId && this.db.getSession(result.sourceSessionId) ? result.sourceSessionId : sessionId;
    if (this.sessions.isRunning(target)) throw new ReviewError('That chat is busy. Try again when it finishes.', 409);
    const note =
      result.target.kind === 'pr'
        ? `They are from PR #${result.target.number}: make sure its branch (${result.prBranch}) is checked out before editing.`
        : null;
    await this.sessions.startTurn(target, fixFindingsPrompt(findings, note));
    return { sessionId: target };
  }

  // ---- "Fix and re-review" loop ----

  private async startLoop(workspace: Workspace, input: StartReviewInput): Promise<Session> {
    const { source, cwd } = this.place(workspace, input);
    if ([...this.runs.values()].some((r) => r.cwd === cwd)) {
      throw new ReviewError('Fix and re-review is already running in this folder.', 409);
    }
    const now = Date.now();
    const run: LoopRun = {
      loop: {
        id: `rloop_${crypto.randomUUID().slice(0, 10)}`,
        workspaceId: workspace.id,
        label: '',
        status: 'reviewing',
        round: 1,
        maxRounds: MAX_REVIEW_ROUNDS,
        reviewSessionIds: [],
        fixSessionId: source?.id ?? null,
        endReason: null,
        message: null,
        unresolved: [],
        findingsSessionId: null,
        createdAt: now,
        updatedAt: now,
      },
      input,
      cwd,
      branch: '',
      requirements: null,
      diffHash: null,
      seen: [],
      sessionId: null,
      turnId: null,
      ends: new Map(),
      settled: new Map(),
      wake: null,
    };
    // Before the first await, so a double click can't start two
    this.runs.set(run.loop.id, run);
    let session: Session;
    try {
      await this.checkLoopBranch(workspace, run);
      run.requirements = this.requirementsFor(input);
      session = await this.reviewRound(workspace, run);
    } catch (err) {
      this.runs.delete(run.loop.id);
      throw err;
    }
    void this.drive(run);
    return session;
  }

  private async currentBranch(cwd: string): Promise<string> {
    return (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
  }

  /** Fixes go to the checked-out branch, so it must be the reviewed one (and stay so). */
  private async checkLoopBranch(workspace: Workspace, run: LoopRun): Promise<void> {
    const { cwd, input } = run;
    const { target } = input;
    if (!(await this.sessions.git.isGitRepo(cwd))) throw new ReviewError('This folder is not a git repository.');
    run.branch = await this.currentBranch(cwd);
    let wanted = target.kind === 'branch' ? target.branch?.trim() || run.branch : run.branch;
    if (target.kind === 'pr') {
      if (!Number.isInteger(target.number) || target.number <= 0) throw new ReviewError('Invalid pull request number.');
      const { token, ...repo } = await this.githubRepo(workspace);
      const info = await getPrInfo(this.gh, repo, target.number, token);
      wanted = info.headRef;
      const upToDate = await runGit(['merge-base', '--is-ancestor', info.headSha, 'HEAD'], { cwd }).then(
        () => true,
        () => false
      );
      if (wanted === run.branch && !upToDate) {
        throw new ReviewError(
          `This copy of ${wanted} doesn't have the PR's latest commit. Pull it before using Fix and re-review.`
        );
      }
      run.prBase = { ref: info.baseRef, title: info.title };
    }
    if (wanted !== run.branch) {
      throw new ReviewError(`Check out ${wanted} before using Fix and re-review: fixes go to the checked-out branch.`);
    }
    if (cwd === workspace.path && workspace.autoPush && workspace.workBranch && workspace.workBranch !== run.branch) {
      throw new ReviewError(
        `Always push moves changes to ${workspace.workBranch}, but ${run.branch} is checked out. Switch branches before using Fix and re-review.`
      );
    }
  }

  private async reviewRound(workspace: Workspace, run: LoopRun): Promise<Session> {
    const { loop } = run;
    loop.status = 'reviewing';
    const { session, turnId } = await this.launch(workspace, run.input, run);
    run.turnId = turnId;
    loop.reviewSessionIds.push(session.id);
    this.saveLoop(loop);
    this.abortIfOver(run);
    return session;
  }

  private async fixRound(workspace: Workspace, run: LoopRun, findings: ReviewFinding[]): Promise<void> {
    const { loop, input } = run;
    if (loop.fixSessionId && !this.db.getSession(loop.fixSessionId)) throw new Error('The chat with the fixes was deleted.');
    await this.assertSameBranch(run);
    this.assertActive(run);
    let modelNote: string | undefined;
    if (!loop.fixSessionId) {
      const mode = APPROVAL_MODES.includes(input.fixApprovalMode!) ? input.fixApprovalMode! : 'ask';
      loop.fixSessionId = this.createChat(workspace.id, input, `Fix review: ${loop.label}`, mode).id;
      // This chat didn't write the change, so it needs to know what was asked for
      if (run.requirements) modelNote = `The change was made for these original requirements:\n${run.requirements}`;
    }
    if (this.sessions.isRunning(loop.fixSessionId)) throw new Error('The chat that should fix the findings is busy.');
    loop.status = 'fixing';
    run.sessionId = loop.fixSessionId;
    this.saveLoop(loop);
    // A normal turn: it follows its chat's approval mode, unlike the reviews
    const { turnId } = await this.sessions.startTurn(loop.fixSessionId, fixFindingsPrompt(findings), undefined, [], { modelNote });
    run.turnId = turnId;
    this.abortIfOver(run);
  }

  private async assertSameBranch(run: LoopRun): Promise<void> {
    const branch = await this.currentBranch(run.cwd);
    if (branch !== run.branch) throw new Error(`The checked-out branch changed from ${run.branch} to ${branch}.`);
  }

  private isOver(run: LoopRun): boolean {
    return !this.runs.has(run.loop.id);
  }

  /** After any wait: the user may have stopped the loop, or the daemon may be closing. Nothing new may start then. */
  private assertActive(run: LoopRun): void {
    if (this.isOver(run) || this.sessions.isStopping) throw new LoopEnded('stopped', 'The loop was stopped.');
  }

  /** Stopped while a turn was starting: that turn must not go on alone. */
  private abortIfOver(run: LoopRun): void {
    if (this.isOver(run) && run.sessionId) this.sessions.abortTurn(run.sessionId);
  }

  /** Waits for the current turn (its commit and push included). Throws when it wasn't a normal end. */
  private async turnReply(run: LoopRun): Promise<string | null> {
    const { sessionId, turnId } = run;
    while (!run.settled.has(turnId!) && !this.isOver(run)) {
      await new Promise<void>((resolve) => (run.wake = resolve));
    }
    // Shutting down: the stored loop is ended at the next start
    if (this.isOver(run) || this.sessions.isStopping) return null;
    const end = run.ends.get(turnId!);
    const push = run.settled.get(turnId!);
    run.sessionId = null;
    run.turnId = null;
    if (!end) throw new Error('The turn ended without a result.');
    if ('error' in end) throw new Error(end.error);
    if (end.status === 'aborted') throw new LoopEnded('stopped', 'The turn was stopped.');
    if (end.status === 'max_steps') throw new Error('The agent reached its step limit before finishing.');
    if (push?.status === 'error') throw new Error(push.message);
    const reply = this.replyOf(sessionId!, turnId!);
    if (isUsageNotice(reply)) throw new LoopEnded('usage_limit', reply.trim());
    return reply;
  }

  private async drive(run: LoopRun): Promise<void> {
    const { loop } = run;
    try {
      for (;;) {
        const reviewId = run.sessionId!;
        const reply = await this.turnReply(run);
        if (reply === null) return;
        const { findings, error, invalid } = parseReviewFindings(reply);
        if (!error) {
          loop.unresolved = findings;
          loop.findingsSessionId = reviewId;
        }
        if (error || invalid > 0) {
          throw new LoopEnded(
            'invalid_findings',
            error ?? `${invalid} of the review's findings could not be read, so it can't count as complete.`
          );
        }
        const blocking = findings.filter(isBlockingFinding);
        if (blocking.length === 0) return this.endLoop(run, 'clean', null);
        if (blocking.every((f) => run.seen.some((s) => isSameFinding(s, f)))) return this.endLoop(run, 'repeated', null);
        if (loop.round >= loop.maxRounds) return this.endLoop(run, 'max_rounds', null);
        run.seen.push(...blocking);

        await this.fixRound(this.loopWorkspace(run), run, blocking);
        if ((await this.turnReply(run)) === null) return;
        await this.assertSameBranch(run);
        this.assertActive(run);
        loop.round++;
        await this.reviewRound(this.loopWorkspace(run), run);
      }
    } catch (err) {
      // Shutting down can fail a step too; the next start ends the loop as interrupted
      if (this.isOver(run) || this.sessions.isStopping) return;
      const message = err instanceof Error ? err.message : String(err);
      const reason = err instanceof LoopEnded ? err.reason : isQuotaError(message) ? 'usage_limit' : 'error';
      this.endLoop(run, reason, message);
    }
  }

  private loopWorkspace(run: LoopRun): Workspace {
    const workspace = this.db.getWorkspace(run.loop.workspaceId);
    if (!workspace) throw new Error('Workspace not found.');
    return workspace;
  }

  private endLoop(run: LoopRun, reason: ReviewLoopEnd, message: string | null): void {
    const { loop } = run;
    loop.status = 'done';
    loop.endReason = reason;
    loop.message = message;
    this.runs.delete(loop.id);
    run.wake?.();
    this.saveLoop(loop);
  }

  private saveLoop(loop: ReviewLoop): void {
    loop.updatedAt = Date.now();
    // Its chats were deleted: nothing left to show it in
    if (loop.reviewSessionIds.some((id) => this.db.getSession(id))) this.db.setMeta(loopKey(loop.id), loop);
    else this.db.deleteMeta(loopKey(loop.id));
    this.sessions.announce({
      type: 'review_loop_updated',
      sessionId: loop.reviewSessionIds.at(-1) ?? '',
      turnId: '',
      workspaceId: loop.workspaceId,
      loopId: loop.id,
    });
  }

  /** Loops cut off by a restart end here; nothing starts by itself, and their last findings are kept. */
  private endInterruptedLoops(): void {
    for (const loop of this.db.listMeta<ReviewLoop>('reviewLoop:')) {
      if (loop.status === 'done') continue;
      this.db.setMeta(loopKey(loop.id), {
        ...loop,
        status: 'done',
        endReason: 'interrupted',
        message: 'AgenticDeck was closed or restarted during the loop.',
        updatedAt: Date.now(),
      } satisfies ReviewLoop);
    }
  }

  /** The loop a chat belongs to (as a review or as the chat with the fixes), newest first. */
  loopOf(sessionId: string): ReviewLoop | null {
    const own = this.db.getMeta<StoredReview>(reviewKey(sessionId))?.loopId;
    if (own) return this.db.getMeta<ReviewLoop>(loopKey(own));
    const [latest] = this.db
      .listMeta<ReviewLoop>('reviewLoop:')
      .filter((l) => l.fixSessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt);
    if (!latest || latest.status !== 'done') return latest ?? null;
    // Old news once the user has gone on in that chat
    const wentOn = this.db.listMessages(sessionId).some((m) => m.role === 'user' && m.createdAt > latest.updatedAt);
    return wentOn ? null : latest;
  }

  /** The user's Stop: ends the loop at once and stops the turn it was running. */
  stopLoop(id: string): ReviewLoop {
    const run = this.runs.get(id);
    if (!run) {
      const stored = this.db.getMeta<ReviewLoop>(loopKey(id));
      if (!stored) throw new ReviewError('Loop not found.', 404);
      return stored;
    }
    const { sessionId, turnId } = run;
    this.endLoop(run, 'stopped', null);
    // A turn that has already ended may have been followed by another one of the user's
    if (sessionId && turnId && !run.ends.has(turnId)) this.sessions.abortTurn(sessionId);
    return run.loop;
  }

  // ---- Auto-review ----

  private async auto(
    workspaceId: string,
    settings: AutoReviewSettings,
    target: ReviewTarget,
    requirements?: string | null
  ): Promise<void> {
    try {
      await this.start(workspaceId, { ...settings, target, requirements });
    } catch (err) {
      console.warn(`Auto-review did not start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async onChainDone(chain: Pick<JobChain, 'workspaceId' | 'jobs'>): Promise<void> {
    const settings = this.getAutoReview(chain.workspaceId);
    if (!settings.onChain) return;
    // Skipped jobs were never carried out
    const jobs = (chain.jobs ?? []).filter((j) => j.status === 'done');
    const requirements = chainRequirements(jobs, requirementsLimit(settings.backend));
    await this.auto(chain.workspaceId, settings, { kind: 'branch' }, requirements);
  }

  async onPrCreated(created: CreatedPullRequest): Promise<void> {
    const wanted = `${created.owner}/${created.repo}`.toLowerCase();
    for (const workspace of this.db.listWorkspaces()) {
      const settings = this.getAutoReview(workspace.id);
      if (!settings.onPr) continue;
      const remote = await this.sessions.git.getRemoteRepo(workspace.path).catch(() => null);
      if (!remote || `${remote.owner}/${remote.repo}`.toLowerCase() !== wanted) continue;
      await this.auto(workspace.id, settings, { kind: 'pr', number: created.pr.number });
      return;
    }
  }
}
