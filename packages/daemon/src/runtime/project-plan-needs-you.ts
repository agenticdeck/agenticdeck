/**
 * Phase 17e: "Needs you" persistence, Pass / Fail / Later actions, next-phase Start gating,
 * and cross-workspace Activity "Needs attention" summaries for plans.
 */
import crypto from 'node:crypto';
import {
  evaluateNextPhaseGate,
  isBlockingFinding,
  type NeedsYouItem,
  type NeedsYouKind,
  type NeedsYouStatus,
  type NextPhaseGate,
  type PhaseReviewRun,
  type PlanAttentionSummary,
  type ProjectPlanPhase,
  type ProjectPlanRun,
  type ProjectPlanRunStopReason,
  type ProjectPlanUpdateProposal,
  type UnapprovedPlanCommand,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { readPlan } from './project-plan-files.js';

export type NeedsYouAction = 'pass' | 'fail' | 'later';

export class NeedsYouError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400
  ) {
    super(message);
    this.name = 'NeedsYouError';
  }
}

export interface SyncPhaseNeedsYouInput {
  workspaceId: string;
  slug: string;
  phase: Pick<ProjectPlanPhase, 'id' | 'title' | 'checks'>;
  /**
   * Latest review run for this phase.
   * Pass `null` when the phase has no review yet; omit (`undefined`) to leave existing
   * `unverified` and `stopped_review` items untouched (e.g. when syncing plan-file edits only).
   */
  review?: PhaseReviewRun | null;
  now?: number;
}

export interface NeedsYouFixJobSpec {
  phaseId: string;
  title: string;
  prompt: string;
}

export interface AnswerNeedsYouResult {
  item: NeedsYouItem;
  /** Non-null only when `action === 'fail'`. Caller creates a linked fix job chain and saves its ID. */
  fixJobSpec: NeedsYouFixJobSpec | null;
}

export type GetUnapprovedForWorkspace = (
  workspace: Workspace
) => Record<string, readonly UnapprovedPlanCommand[]>;

const ACTION_TO_STATUS: Record<NeedsYouAction, NeedsYouStatus> = {
  pass: 'passed',
  fail: 'failed',
  later: 'later',
};

function needsYouId(
  workspaceId: string,
  slug: string,
  phaseId: string,
  kind: NeedsYouKind,
  key: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${workspaceId}\0${slug}\0${phaseId}\0${kind}\0${key}`)
    .digest('hex')
    .slice(0, 16);
  return `ny_${kind}_${digest}`;
}

function latestRoundWithResults(review: PhaseReviewRun) {
  return (
    [...review.rounds]
      .reverse()
      .find((r) => r.checks.length > 0 || r.autoResults.length > 0 || r.finishedAt !== null) ??
    review.rounds.at(-1) ??
    null
  );
}

function hasUnresolvedFailures(review: PhaseReviewRun): boolean {
  const latest = latestRoundWithResults(review);
  if (!latest) return false;
  if (latest.autoResults.some((r) => !r.ok)) return true;
  if (latest.checks.some((c) => c.verdict === 'fail')) return true;
  if (latest.findings.some(isBlockingFinding)) return true;
  return false;
}

function isStoppedReviewBlocking(review: PhaseReviewRun): boolean {
  switch (review.stopReason) {
    case 'fix_chain_paused':
    case 'merge_failed':
    case 'max_rounds':
    case 'repeated':
    case 'no_changes':
      return true;
    case 'unverified_only':
    case 'cancelled':
      return false;
    case 'error':
    case null:
    default:
      return hasUnresolvedFailures(review);
  }
}

function stopReasonLabel(review: PhaseReviewRun): string {
  switch (review.stopReason) {
    case 'max_rounds':
      return `Stopped after ${review.maxRounds} review rounds without passing`;
    case 'repeated':
      return 'Stopped because the same failures kept repeating';
    case 'no_changes':
      return 'Stopped because the fix round made no code changes';
    case 'fix_chain_paused':
      return 'Stopped because the fix chain paused';
    case 'merge_failed':
      return 'Stopped because merging the fix branch failed';
    case 'unverified_only':
      return 'Stopped with only unverified checks remaining';
    case 'cancelled':
      return 'Review was cancelled';
    case 'error':
    default:
      return 'Review stopped due to an error';
  }
}

function stoppedReviewNextSteps(review: PhaseReviewRun): string {
  switch (review.stopReason) {
    case 'fix_chain_paused':
      return 'Open the paused fix chain, resolve why it paused (quota, approval, or error), then resume it or re-run the review.';
    case 'merge_failed':
      return 'Resolve the merge conflict in the workspace or fix branch worktree, then re-run the phase review.';
    case 'max_rounds':
    case 'repeated':
    case 'no_changes':
      return 'Inspect the remaining failed checks and blocking findings in the latest review round, fix them (or click Fail to queue a fix job), then re-run the review.';
    case 'unverified_only':
      return 'Verify each listed unverified check manually, then mark each item Pass, Fail, or Later.';
    case 'cancelled':
      return 'Re-run the phase review when ready, or mark this item Pass if you reviewed manually.';
    case 'error':
    default:
      return 'Inspect the error message above, fix the underlying issue, then re-run the phase review.';
  }
}

function formatStoppedReviewSteps(review: PhaseReviewRun): string {
  const lines: string[] = [`Stop reason: ${stopReasonLabel(review)} (${review.stopReason ?? 'unknown'}).`];
  if (review.stopMessage?.trim()) lines.push(`Details: ${review.stopMessage.trim()}`);

  const latest = latestRoundWithResults(review);
  if (latest) {
    const failedAuto = latest.autoResults.filter((r) => !r.ok).map((r) => r.checkId);
    const failedReview = latest.checks.filter((c) => c.verdict === 'fail').map((c) => c.id);
    const blockingFindings = latest.findings.filter(isBlockingFinding);
    if (failedAuto.length > 0) lines.push(`Failed auto checks: ${failedAuto.join(', ')}`);
    if (failedReview.length > 0) lines.push(`Failed review checks: ${failedReview.join(', ')}`);
    if (blockingFindings.length > 0) {
      lines.push(`Blocking findings: ${blockingFindings.length} (${blockingFindings.map((f) => f.file).join(', ')})`);
    }
  }

  lines.push(`Next steps: ${stoppedReviewNextSteps(review)}`);
  return lines.join('\n');
}

function itemsEqual(a: NeedsYouItem, b: NeedsYouItem): boolean {
  return (
    a.kind === b.kind &&
    a.checkId === b.checkId &&
    a.reviewId === b.reviewId &&
    a.title === b.title &&
    a.steps === b.steps &&
    a.blocking === b.blocking &&
    a.status === b.status &&
    a.note === b.note &&
    a.fixChainId === b.fixChainId
  );
}

/**
 * Reconciles `project_plan_needs_you` rows for one phase:
 * - Syncs every `you` check (preserves user decision when text/blocking are unchanged; resets to `waiting` on change).
 * - When `review` is provided, upserts `unverified` checks (non-blocking) from the latest round and removes stale ones
 *   once a subsequent review passes them.
 * - When `review.status === 'stopped'`, upserts a `stopped_review` item (blocking when stopped due to failed checks,
 *   blocking findings, paused fix chain, or merge failure).
 */
export function syncPhaseNeedsYou(db: LocalCodeDatabase, input: SyncPhaseNeedsYouInput): NeedsYouItem[] {
  const { workspaceId, slug, phase } = input;
  const now = input.now ?? Date.now();
  const existingItems = db.listPlanNeedsYouItems({ workspaceId, slug, phaseId: phase.id });
  const byId = new Map(existingItems.map((item) => [item.id, item]));
  const desired: NeedsYouItem[] = [];

  // 1. `you` checks from the phase spec.
  for (const check of phase.checks) {
    if (check.kind !== 'you') continue;
    const id = needsYouId(workspaceId, slug, phase.id, 'you', check.id);
    const title = `${check.id}${check.blocking ? ' (blocking)' : ''} · ${phase.title}`;
    const existing = byId.get(id);
    if (existing) {
      const unchanged = existing.steps === check.text && existing.blocking === check.blocking;
      desired.push({
        ...existing,
        title,
        steps: check.text,
        blocking: check.blocking,
        status: unchanged ? existing.status : 'waiting',
        note: unchanged ? existing.note : null,
        fixChainId: unchanged ? existing.fixChainId : null,
        updatedAt: unchanged && existing.title === title ? existing.updatedAt : now,
      });
    } else {
      desired.push({
        id,
        workspaceId,
        slug,
        phaseId: phase.id,
        kind: 'you',
        checkId: check.id,
        reviewId: null,
        title,
        steps: check.text,
        blocking: check.blocking,
        status: 'waiting',
        note: null,
        fixChainId: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  // 2. `unverified` checks and `stopped_review` from the latest review run.
  if (input.review === undefined) {
    // Caller did not supply review state: keep existing review-derived items untouched.
    for (const item of existingItems) {
      if (item.kind === 'unverified' || item.kind === 'stopped_review') {
        desired.push(item);
      }
    }
  } else if (input.review !== null) {
    const review = input.review;
    const latestRound = latestRoundWithResults(review);
    const checkById = new Map(phase.checks.map((c) => [c.id, c]));

    for (const verdict of latestRound?.checks ?? []) {
      if (verdict.verdict !== 'unverified') continue;
      const id = needsYouId(workspaceId, slug, phase.id, 'unverified', verdict.id);
      const spec = checkById.get(verdict.id);
      const title = `Unverified: ${verdict.id} · ${phase.title}`;
      const steps = [
        ...(spec?.text ? [`Check: ${spec.text}`] : []),
        `Could not verify automatically: ${verdict.evidence}`,
        'Verify this check manually, then choose Pass, Fail, or Later.',
      ].join('\n');
      const existing = byId.get(id);
      if (existing) {
        const unchanged = existing.reviewId === review.id && existing.steps === steps;
        desired.push({
          ...existing,
          reviewId: review.id,
          title,
          steps,
          blocking: false,
          status: unchanged ? existing.status : 'waiting',
          note: unchanged ? existing.note : null,
          fixChainId: unchanged ? existing.fixChainId : null,
          updatedAt: unchanged && existing.title === title ? existing.updatedAt : now,
        });
      } else {
        desired.push({
          id,
          workspaceId,
          slug,
          phaseId: phase.id,
          kind: 'unverified',
          checkId: verdict.id,
          reviewId: review.id,
          title,
          steps,
          blocking: false,
          status: 'waiting',
          note: null,
          fixChainId: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    if (review.status === 'stopped') {
      const id = needsYouId(workspaceId, slug, phase.id, 'stopped_review', 'latest');
      const blocking = isStoppedReviewBlocking(review);
      const title = `Stopped review: ${phase.id} · ${phase.title}`;
      const steps = formatStoppedReviewSteps(review);
      const existing = byId.get(id);
      if (existing) {
        const unchanged =
          existing.reviewId === review.id && existing.steps === steps && existing.blocking === blocking;
        desired.push({
          ...existing,
          reviewId: review.id,
          title,
          steps,
          blocking,
          status: unchanged ? existing.status : 'waiting',
          note: unchanged ? existing.note : null,
          fixChainId: unchanged ? existing.fixChainId : null,
          updatedAt: unchanged && existing.title === title ? existing.updatedAt : now,
        });
      } else {
        desired.push({
          id,
          workspaceId,
          slug,
          phaseId: phase.id,
          kind: 'stopped_review',
          checkId: null,
          reviewId: review.id,
          title,
          steps,
          blocking,
          status: 'waiting',
          note: null,
          fixChainId: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
  }

  const desiredIds = new Set(desired.map((item) => item.id));
  const hasStale = existingItems.some((item) => !desiredIds.has(item.id));

  if (hasStale) {
    // shortcut: database.ts provides deletePlanNeedsYouForPhase only; replace phase rows synchronously
    // (node:sqlite is sync, no await in between) so stale unverified/stopped items are removed without modifying database.ts.
    db.deletePlanNeedsYouForPhase(workspaceId, slug, phase.id);
    for (const item of desired) {
      db.upsertPlanNeedsYouItem(item);
    }
  } else {
    for (const item of desired) {
      const existing = byId.get(item.id);
      if (!existing || !itemsEqual(existing, item)) {
        db.upsertPlanNeedsYouItem(item);
      }
    }
  }

  return desired;
}

/**
 * Persists a user's Pass / Fail / Later decision on a "Needs you" item.
 * For `fail`, returns a structured `fixJobSpec` so the caller can create a linked fix job chain
 * and store its `fixChainId` back on the item via `db.updatePlanNeedsYouStatus`.
 */
export function answerNeedsYouItem(
  db: LocalCodeDatabase,
  workspaceId: string,
  slug: string,
  itemId: string,
  action: NeedsYouAction,
  note?: string
): AnswerNeedsYouResult {
  const status = ACTION_TO_STATUS[action];
  if (!status) {
    throw new NeedsYouError(`Invalid action: ${String(action)}. Expected pass, fail, or later.`, 400);
  }
  const existing = db.getPlanNeedsYouItem(itemId);
  if (!existing || existing.workspaceId !== workspaceId || existing.slug !== slug) {
    throw new NeedsYouError('"Needs you" item not found.', 404);
  }

  const normalizedNote = note === undefined ? undefined : note.trim() || null;
  const updated = db.updatePlanNeedsYouStatus(itemId, {
    status,
    note: normalizedNote,
    updatedAt: Date.now(),
  })!;

  if (action !== 'fail') {
    return { item: updated, fixJobSpec: null };
  }

  const label = updated.checkId ? `${updated.checkId}` : updated.kind.replace('_', ' ');
  const promptLines = [
    `Fix failed "Needs you" item ${label} in phase ${updated.phaseId} (${updated.title}).`,
    '',
    'Steps / check details:',
    updated.steps,
  ];
  if (updated.note) {
    promptLines.push('', 'User note:', updated.note);
  }
  promptLines.push(
    '',
    'Make the smallest targeted change to resolve the issue, run the relevant tests, and report what changed.'
  );

  return {
    item: updated,
    fixJobSpec: {
      phaseId: updated.phaseId,
      title: `Fix ${label}: ${updated.title}`.slice(0, 80),
      prompt: promptLines.join('\n'),
    },
  };
}

/**
 * Evaluates whether the next phase can start based on the plan's configured threshold
 * (default 5) and all persisted "Needs you" items.
 */
export function getNextPhaseGate(
  db: LocalCodeDatabase,
  workspaceId: string,
  slug: string
): NextPhaseGate {
  const settings = db.getProjectPlanSettings(workspaceId, slug);
  const items = db.listPlanNeedsYouItems({ workspaceId, slug });
  return evaluateNextPhaseGate(items, settings.needsYouThreshold);
}

function latestReviewPerPlan(reviews: readonly PhaseReviewRun[]): Map<string, PhaseReviewRun> {
  const bySlug = new Map<string, PhaseReviewRun>();
  // `listProjectPlanReviews` returns newest first.
  for (const review of reviews) {
    const prev = bySlug.get(review.slug);
    if (!prev) {
      bySlug.set(review.slug, review);
      continue;
    }
    // Prefer awaiting_approval > stopped > active > other when picking the headline status.
    const rank = (r: PhaseReviewRun) =>
      r.status === 'awaiting_approval' ? 4 : r.status === 'stopped' ? 3 : r.status === 'clean' ? 1 : 2;
    if (rank(review) > rank(prev)) {
      bySlug.set(review.slug, review);
    }
  }
  return bySlug;
}

function readPlanMeta(
  workspace: Workspace,
  slug: string
): { title: string; phaseTitles: Map<string, string> } {
  const phaseTitles = new Map<string, string>();
  try {
    const file = readPlan(workspace.path, slug);
    if (file) {
      for (const p of file.plan.phases) {
        phaseTitles.set(p.id, p.title);
      }
      return { title: file.plan.title || slug, phaseTitles };
    }
  } catch {
    // Workspace folder may be unavailable in tests or temporarily detached.
  }
  return { title: slug, phaseTitles };
}

function handsOffStoppedLabel(reason: ProjectPlanRunStopReason): string {
  switch (reason) {
    case 'phase_wait':
      return 'Waiting before next phase';
    case 'review_not_clean':
      return 'Hands-off stopped: review not clean';
    case 'blocking_needs_you':
      return 'Hands-off stopped: blocking Needs you item';
    case 'needs_you_threshold':
      return 'Hands-off stopped: Needs you threshold reached';
    case 'chain_paused':
      return 'Hands-off stopped: job chain paused';
    case 'merge_failed':
      return 'Hands-off stopped: merge failed';
    case 'unapproved_commands':
      return 'Hands-off stopped: commands awaiting approval';
    case 'invalid_job_list':
      return 'Hands-off stopped: invalid job list';
    case 'limit_jobs':
      return 'Hands-off stopped: job limit reached';
    case 'limit_time':
      return 'Hands-off stopped: time limit reached';
    case 'plan_errors':
      return 'Hands-off stopped: plan file has errors';
    case 'plan_update_proposed':
      return 'Hands-off paused for proposed plan update';
    case 'error':
      return 'Hands-off stopped due to an error';
    case 'user':
    default:
      return 'Hands-off stopped';
  }
}

function formatAttentionReason(
  blockingCount: number,
  waitingCount: number,
  unapprovedCommandCount: number,
  reviewStatus: PhaseReviewRun['status'] | null,
  pendingProposalCount: number,
  handsOffStoppedReason: ProjectPlanRunStopReason | null
): string {
  const parts: string[] = [];
  if (blockingCount > 0) {
    parts.push(`${blockingCount} blocking ${blockingCount === 1 ? 'item' : 'items'}`);
  }
  const nonBlockingWaiting = Math.max(0, waitingCount - blockingCount);
  if (nonBlockingWaiting > 0) {
    parts.push(`${nonBlockingWaiting} waiting ${nonBlockingWaiting === 1 ? 'item' : 'items'}`);
  } else if (waitingCount > 0 && blockingCount === 0) {
    parts.push(`${waitingCount} waiting ${waitingCount === 1 ? 'item' : 'items'}`);
  }
  if (unapprovedCommandCount > 0) {
    parts.push(
      `${unapprovedCommandCount} ${unapprovedCommandCount === 1 ? 'command' : 'commands'} awaiting approval`
    );
  } else if (reviewStatus === 'awaiting_approval') {
    parts.push('Review awaiting command approval');
  }
  if (pendingProposalCount > 0) {
    parts.push(
      `${pendingProposalCount} pending plan ${pendingProposalCount === 1 ? 'update' : 'updates'}`
    );
  }
  if (handsOffStoppedReason) {
    parts.push(handsOffStoppedLabel(handsOffStoppedReason));
  }
  if (parts.length === 0 && reviewStatus === 'stopped') {
    return 'Phase review stopped';
  }
  return parts.join(', ');
}

/**
 * Builds the cross-workspace `PlanAttentionSummary` list for Activity's "Needs attention"
 * (unresolved "Needs you" items, reviews awaiting `auto` command approval, pending between-phases
 * plan update proposals, and stopped hands-off runs that need user input).
 */
export function listPlanAttention(
  db: LocalCodeDatabase,
  workspaces: readonly Workspace[],
  getUnapprovedForWorkspace: GetUnapprovedForWorkspace = () => ({})
): PlanAttentionSummary[] {
  const summaries: PlanAttentionSummary[] = [];

  for (const workspace of workspaces) {
    const items = db.listPlanNeedsYouItems({ workspaceId: workspace.id, unresolvedOnly: true });
    const reviews = db.listProjectPlanReviews({ workspaceId: workspace.id });
    const headlineReviews = latestReviewPerPlan(reviews);
    const unapprovedBySlug = getUnapprovedForWorkspace(workspace) ?? {};
    const pendingProposals = db.listProjectPlanProposals({
      workspaceId: workspace.id,
      status: 'pending',
    });
    const runs = db.listProjectPlanRuns({ workspaceId: workspace.id });

    const slugs = new Set<string>();
    const itemsBySlug = new Map<string, NeedsYouItem[]>();
    for (const item of items) {
      slugs.add(item.slug);
      const list = itemsBySlug.get(item.slug) ?? [];
      list.push(item);
      itemsBySlug.set(item.slug, list);
    }
    for (const [slug, cmds] of Object.entries(unapprovedBySlug)) {
      if (cmds.length > 0) slugs.add(slug);
    }
    for (const [slug, review] of headlineReviews) {
      if (review.status === 'awaiting_approval') slugs.add(slug);
    }

    const pendingProposalsBySlug = new Map<string, ProjectPlanUpdateProposal[]>();
    for (const proposal of pendingProposals) {
      slugs.add(proposal.slug);
      const list = pendingProposalsBySlug.get(proposal.slug) ?? [];
      list.push(proposal);
      pendingProposalsBySlug.set(proposal.slug, list);
    }

    // `listProjectPlanRuns` is ordered newest-first, so the first entry per slug is the latest run.
    const latestRunBySlug = new Map<string, ProjectPlanRun>();
    for (const run of runs) {
      if (!latestRunBySlug.has(run.slug)) {
        latestRunBySlug.set(run.slug, run);
      }
    }
    for (const [slug, run] of latestRunBySlug) {
      if (run.status === 'stopped' && run.stopReason && run.stopReason !== 'user') {
        slugs.add(slug);
      }
    }

    for (const slug of slugs) {
      const planItems = itemsBySlug.get(slug) ?? [];
      const unapproved = unapprovedBySlug[slug] ?? [];
      const review = headlineReviews.get(slug) ?? null;
      const planProposals = pendingProposalsBySlug.get(slug) ?? [];
      const latestRun = latestRunBySlug.get(slug) ?? null;

      let blockingCount = 0;
      let waitingCount = 0;
      let latestAt = review?.updatedAt ?? 0;
      for (const item of planItems) {
        if (item.blocking && item.status !== 'passed') blockingCount++;
        if (item.status === 'waiting' || item.status === 'later' || item.status === 'failed') waitingCount++;
        if (item.updatedAt > latestAt) latestAt = item.updatedAt;
      }
      for (const proposal of planProposals) {
        if (proposal.updatedAt > latestAt) latestAt = proposal.updatedAt;
      }

      const pendingProposalCount = planProposals.length;
      const handsOffStoppedReason: ProjectPlanRunStopReason | null =
        latestRun && latestRun.status === 'stopped' && latestRun.stopReason && latestRun.stopReason !== 'user'
          ? latestRun.stopReason
          : null;
      if (handsOffStoppedReason && latestRun && latestRun.updatedAt > latestAt) {
        latestAt = latestRun.updatedAt;
      }

      const unapprovedCommandCount = unapproved.length;
      const reviewStatus = review?.status ?? null;
      if (
        blockingCount === 0 &&
        waitingCount === 0 &&
        unapprovedCommandCount === 0 &&
        reviewStatus !== 'awaiting_approval' &&
        pendingProposalCount === 0 &&
        !handsOffStoppedReason
      ) {
        continue;
      }

      const primaryItem = planItems.find((i) => i.blocking && i.status !== 'passed') ?? planItems[0] ?? null;
      const phaseId =
        primaryItem?.phaseId ??
        (reviewStatus === 'awaiting_approval' ? review?.phaseId ?? null : null) ??
        unapproved.find((c) => c.phaseId)?.phaseId ??
        planProposals[0]?.afterPhaseId ??
        (handsOffStoppedReason ? latestRun?.currentPhaseId ?? null : null) ??
        review?.phaseId ??
        null;

      const meta = readPlanMeta(workspace, slug);
      summaries.push({
        workspaceId: workspace.id,
        slug,
        planTitle: meta.title,
        phaseId,
        phaseTitle: phaseId ? meta.phaseTitles.get(phaseId) ?? null : null,
        blockingCount,
        waitingCount,
        unapprovedCommandCount,
        reviewStatus,
        pendingProposalCount,
        handsOffStoppedReason,
        reason: formatAttentionReason(
          blockingCount,
          waitingCount,
          unapprovedCommandCount,
          reviewStatus,
          pendingProposalCount,
          handsOffStoppedReason
        ),
        updatedAt: latestAt,
      });
    }
  }

  summaries.sort((a, b) => {
    const aBlock = a.blockingCount > 0 ? 1 : 0;
    const bBlock = b.blockingCount > 0 ? 1 : 0;
    if (aBlock !== bBlock) return bBlock - aBlock;

    const aApproval = a.unapprovedCommandCount > 0 || a.reviewStatus === 'awaiting_approval' ? 1 : 0;
    const bApproval = b.unapprovedCommandCount > 0 || b.reviewStatus === 'awaiting_approval' ? 1 : 0;
    if (aApproval !== bApproval) return bApproval - aApproval;

    const aHandsOffOrProposal =
      (a.pendingProposalCount ?? 0) > 0 || Boolean(a.handsOffStoppedReason) ? 1 : 0;
    const bHandsOffOrProposal =
      (b.pendingProposalCount ?? 0) > 0 || Boolean(b.handsOffStoppedReason) ? 1 : 0;
    if (aHandsOffOrProposal !== bHandsOffOrProposal) return bHandsOffOrProposal - aHandsOffOrProposal;

    return b.updatedAt - a.updatedAt;
  });

  return summaries;
}
