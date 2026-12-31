import type {
  ChainFallbackAgent,
  ApprovalMode,
  ChainJob,
  ChainJobSettings,
  ChainPauseReason,
  JobChain,
  McpServerConfig,
  Session,
  SessionBackend,
  StoredMessage,
  ThinkingMode,
  Workspace,
} from '../types';
import type { ParsedJob } from './job-blocks';
import { type AvailableChainModels, resolveJobProposalSettings } from './model-matching';
import { newChatSettingsFrom } from './new-chat-from';

export type { AvailableChainModels };

/** One job in the "Run as chain" dialog, before the chain is created. */
export interface JobDraft extends ChainJobSettings {
  key: string;
  selected: boolean;
  number: number;
  title: string;
  prompt: string;
  afterNote: string | null;
  after: number[];
  /** Model name or tier proposed in the assistant's plan, if any. */
  proposedModel: string | null;
  /** Effort level proposed in the assistant's plan, if any. */
  proposedEffort: ThinkingMode | null;
}

/** Workspace fields that decide whether unattended jobs may default to `auto-all`. */
export type AutonomyWorkspace = Pick<Workspace, 'trusted' | 'allowAutonomousAutoAll'>;

/**
 * Default approval mode for unattended chain / schedule jobs: `auto-edit`, unless the workspace is
 * trusted AND opted into autonomous Auto-All (same rule as daemon `jobSettingsFrom`: keep in sync).
 */
export function defaultAutonomousApproval(workspace?: AutonomyWorkspace | null): ApprovalMode {
  return workspace?.trusted === true && workspace.allowAutonomousAutoAll === true ? 'auto-all' : 'auto-edit';
}

/** Backends whose CLI can't apply AgenticDeck allow / deny rules, so `auto-all` runs unguarded. */
export function backendCannotEnforceDenyRules(backend: SessionBackend, codexTransport?: string | null): boolean {
  if (backend === 'antigravity') return true;
  // `codex exec` has no approval cards nor permission rules; `codex app-server` (auto) enforces them
  return backend === 'codex' && codexTransport === 'exec';
}

/** Warning shown when `auto-all` is picked on a backend that can't enforce deny rules, else null. */
export function autoAllEnforcementWarning(
  settings: Pick<ChainJobSettings, 'backend' | 'approvalMode'>,
  codexTransport?: string | null
): string | null {
  if (settings.approvalMode !== 'auto-all' || !backendCannotEnforceDenyRules(settings.backend, codexTransport)) return null;
  const name = settings.backend === 'antigravity' ? 'Antigravity' : 'Codex (codex exec)';
  return `${name} can't enforce AgenticDeck deny rules: in Auto-All it may run any command or edit any file without asking.`;
}

/**
 * Everything to warn about before unattended jobs are saved or started in `workspace`: an untrusted
 * folder, Auto-All without the opt-in (both refused by the daemon) and Auto-All without deny rules.
 */
export function autonomyWarnings(
  settings: Array<Pick<ChainJobSettings, 'backend' | 'approvalMode'>>,
  workspace?: AutonomyWorkspace | null,
  codexTransport?: string | null
): string[] {
  const warnings = new Set<string>();
  if (workspace && workspace.trusted === false) {
    warnings.add('This workspace is untrusted: job chains and schedules are blocked until you trust it (Chat Settings → Security & Sandbox).');
  } else if (workspace && !workspace.allowAutonomousAutoAll && settings.some((s) => s.approvalMode === 'auto-all')) {
    warnings.add(
      'Autonomous Auto-All is off for this workspace: pick Auto-Edit or Ask, or open Chat Settings (gear icon to the right of the chat name) → Security & Sandbox (not inside the Job Chain modal), check "Trust this workspace" first, then enable "Allow autonomous Auto-All".'
    );
  }
  for (const s of settings) {
    const warning = autoAllEnforcementWarning(s, codexTransport);
    if (warning) warnings.add(warning);
  }
  return [...warnings];
}

/** Job settings a new chain job copies from the chat it was started from (same rules as the New chat button, except approval mode follows `defaultAutonomousApproval`). */
export function jobDefaultsFrom(source: Session | null | undefined, workspace?: AutonomyWorkspace | null): ChainJobSettings {
  const s = newChatSettingsFrom(source);
  return {
    backend: s.create.backend,
    modelId: s.create.modelId,
    claudeModel: s.patch.claudeModel,
    antigravityModel: s.patch.antigravityModel,
    codexModel: s.patch.codexModel,
    thinkingMode: s.patch.thinkingMode,
    approvalMode: defaultAutonomousApproval(workspace),
    enabledMcpServers: [...s.create.enabledMcpServers],
  };
}

/** Applies a draft's proposed model & effort for its current backend using the available model lists. */
export function applyProposalToDraft(draft: JobDraft, available?: AvailableChainModels): JobDraft {
  return resolveJobProposalSettings(
    draft,
    { proposedModel: draft.proposedModel, proposedEffort: draft.proposedEffort },
    available
  );
}

export function jobDraftsFrom(
  parsed: ParsedJob[],
  source: Session | null | undefined,
  available?: AvailableChainModels,
  workspace?: AutonomyWorkspace | null
): JobDraft[] {
  const defaults = jobDefaultsFrom(source, workspace);
  return parsed.map((job, i) =>
    applyProposalToDraft(
      {
        ...defaults,
        enabledMcpServers: [...defaults.enabledMcpServers],
        key: `draft_${i}`,
        selected: true,
        number: job.number,
        title: job.title,
        prompt: job.prompt,
        afterNote: job.afterNote,
        after: job.after,
        proposedModel: job.proposedModel ?? null,
        proposedEffort: job.proposedEffort ?? null,
      },
      available
    )
  );
}

/** Compact summary shown on a collapsed job row in the Run as chain dialog. */
export function draftSummaryLabel(draft: JobDraft, available?: AvailableChainModels): string {
  const parts: string[] = [AGENT_LABELS[draft.backend]];
  let modelLabel: string | null = null;
  if (draft.backend === 'claude-code' && draft.claudeModel) {
    modelLabel =
      available?.claudeModels?.find((m) => m.id === draft.claudeModel)?.label ?? draft.claudeModel;
  } else if (draft.backend === 'antigravity' && draft.antigravityModel) {
    modelLabel =
      available?.antigravityModels?.find((m) => m.id === draft.antigravityModel)?.label ?? draft.antigravityModel;
  } else if (draft.backend === 'codex' && draft.codexModel) {
    modelLabel = available?.codexModels?.find((m) => m.id === draft.codexModel)?.label ?? draft.codexModel;
  } else if (draft.backend === 'lmstudio' && draft.modelId) {
    modelLabel = draft.modelId;
  }
  if (modelLabel) parts.push(modelLabel);
  if (draft.thinkingMode !== 'default') {
    const effortWord = draft.thinkingMode === 'none' ? 'lowest' : draft.thinkingMode;
    // Avoid repeating effort when the Antigravity model label already includes it, e.g. "Gemini Neon (High)"
    if (!modelLabel || !new RegExp(`\\(${effortWord}\\)$`, 'i').test(modelLabel)) {
      parts.push(effortWord);
    }
  }
  parts.push(APPROVAL_LABELS[draft.approvalMode]);
  return parts.join(' · ');
}

/** Moves the draft at `from` one place up (-1) or down (+1); out-of-range moves return the list unchanged. */
export function moveDraft<T>(list: T[], from: number, delta: -1 | 1): T[] {
  const to = from + delta;
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** Ticked jobs, in the dialog's order, as the daemon's `POST /api/job-chains` job inputs. */
export function jobInputsFrom(drafts: JobDraft[]) {
  const ticked = drafts.filter((d) => d.selected && d.prompt.trim());
  const keyByNumber = new Map<number, string>();
  for (const d of ticked) {
    if (!keyByNumber.has(d.number)) keyByNumber.set(d.number, d.key);
  }
  return ticked.map((d) => {
    const dependsOn = d.after
      .filter((n) => n !== d.number)
      .map((n) => keyByNumber.get(n))
      .filter((k): k is string => Boolean(k));
    return {
      id: d.key,
      title: d.title.trim() || `Job ${d.number}`,
      prompt: d.prompt.trim(),
      dependsOn: [...new Set(dependsOn)],
      backend: d.backend,
      modelId: d.backend === 'lmstudio' ? d.modelId : null,
      claudeModel: d.claudeModel,
      antigravityModel: d.antigravityModel,
      codexModel: d.codexModel,
      thinkingMode: d.thinkingMode,
      approvalMode: d.approvalMode,
      enabledMcpServers: d.enabledMcpServers,
    };
  });
}

/**
 * True when the drafts carry explicit dependency notes and at least two ticked jobs are
 * independent of each other (neither transitively depends on the other), so running them
 * in parallel worktrees would save time.
 */
export function hasParallelOpportunity(drafts: JobDraft[]): boolean {
  const ticked = drafts.filter((d) => d.selected && d.prompt.trim());
  if (ticked.length < 2) return false;
  const hasAnnotations = ticked.some((d) => d.after.length > 0 || Boolean(d.afterNote));
  if (!hasAnnotations) return false;

  const byNum = new Map<number, JobDraft>();
  for (const d of ticked) {
    if (!byNum.has(d.number)) byNum.set(d.number, d);
  }
  const ancestors = (num: number): Set<number> => {
    const seen = new Set<number>();
    const stack = [...(byNum.get(num)?.after ?? [])];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n === num || seen.has(n) || !byNum.has(n)) continue;
      seen.add(n);
      stack.push(...(byNum.get(n)?.after ?? []));
    }
    return seen;
  };
  const ancMap = new Map<number, Set<number>>();
  for (const d of ticked) ancMap.set(d.number, ancestors(d.number));

  for (let i = 0; i < ticked.length; i++) {
    for (let j = i + 1; j < ticked.length; j++) {
      const a = ticked[i]!.number;
      const b = ticked[j]!.number;
      if (a === b) continue;
      if (!ancMap.get(a)?.has(b) && !ancMap.get(b)?.has(a)) return true;
    }
  }
  return false;
}

/**
 * Ticked jobs that run before a job they are listed to wait for ("after Job 3" placed above Job 3),
 * or that wait for a job left unticked (or form a cycle in parallel mode). Returns a warning per problem.
 */
export function orderWarnings(drafts: JobDraft[], allowParallel = false): string[] {
  const ticked = drafts.filter((d) => d.selected);
  const position = new Map<number, number>();
  ticked.forEach((d, i) => {
    if (!position.has(d.number)) position.set(d.number, i);
  });
  const all = new Set(drafts.map((d) => d.number));
  const warnings: string[] = [];
  ticked.forEach((d, i) => {
    for (const dep of d.after) {
      if (dep === d.number) continue;
      const at = position.get(dep);
      if (at === undefined) {
        if (all.has(dep)) warnings.push(`Job ${d.number} waits for Job ${dep}, which is unticked.`);
      } else if (!allowParallel && at > i) {
        warnings.push(`Job ${d.number} waits for Job ${dep}, which now runs after it.`);
      }
    }
  });
  if (allowParallel) {
    const byNum = new Map<number, JobDraft>();
    for (const d of ticked) if (!byNum.has(d.number)) byNum.set(d.number, d);
    const state = new Map<number, 1 | 2>();
    let hasCycle = false;
    const visit = (n: number) => {
      const s = state.get(n);
      if (s === 1) {
        hasCycle = true;
        return;
      }
      if (s === 2) return;
      state.set(n, 1);
      for (const dep of byNum.get(n)?.after ?? []) {
        if (dep !== n && byNum.has(dep)) visit(dep);
      }
      state.set(n, 2);
    };
    for (const d of ticked) visit(d.number);
    if (hasCycle) warnings.push('Job dependencies contain a cycle.');
  }
  return warnings;
}

/** True when a ticked job asks before each tool call: the chain then waits at every approval. */
export function hasAskJobs(drafts: JobDraft[]): boolean {
  return drafts.some((d) => d.selected && d.approvalMode === 'ask');
}

export function chainTitleFor(drafts: JobDraft[], sourceTitle: string | null | undefined): string {
  const ticked = drafts.filter((d) => d.selected);
  if (sourceTitle?.trim()) return `Jobs from ${sourceTitle.trim()}`.slice(0, 120);
  if (ticked.length === 0) return 'Job chain';
  return (ticked.length === 1 ? ticked[0]!.title : `${ticked[0]!.title} + ${ticked.length - 1} more`).slice(0, 120);
}

export function reasonLabel(reason: ChainPauseReason): string {
  switch (reason) {
    case 'blocked':
      return 'blocked';
    case 'error':
      return 'error';
    case 'stopped':
      return 'stopped by the user';
    case 'step_limit':
      return 'step limit';
    case 'push_conflict':
      return 'push conflict';
    case 'merge_conflict':
      return 'merge conflict';
    case 'verify_failed':
      return 'verification failed';
    case 'ci_failed':
      return 'CI checks failed';
    case 'sensitive_changes':
      return 'sensitive file changes';
    case 'usage_limit':
      return 'usage limit';
    case 'missing_marker':
      return 'no JOB DONE line';
    case 'user':
      return 'paused by the user';
  }
}

export type PillTone = 'running' | 'waiting' | 'paused' | 'done' | 'cancelled';

/**
 * Sidebar pill: "2/5" while running (current job / all jobs), or "2 parallel · 1/5" when multiple
 * run at once. The title also says when a job's chat is resolving a merge conflict.
 */
export function chainProgress(chain: JobChain): { label: string; tone: PillTone; title: string } {
  const progress = baseChainProgress(chain);
  const resolving = chain.jobs.filter(isResolvingConflict).length;
  if (resolving === 0 || (chain.status !== 'running' && chain.status !== 'waiting')) return progress;
  const what = resolving === 1 ? 'a job is resolving a merge conflict' : `${resolving} jobs are resolving merge conflicts`;
  return { ...progress, title: `${progress.title}; ${what}` };
}

function baseChainProgress(chain: JobChain): { label: string; tone: PillTone; title: string } {
  const total = chain.jobs.length;
  const finished = chain.jobs.filter((j) => j.status === 'done' || j.status === 'skipped').length;
  const runningCount = chain.jobs.filter((j) => j.status === 'running').length;
  const runningIndex = chain.jobs.findIndex((j) => j.status === 'running');
  const current = runningIndex >= 0 ? runningIndex + 1 : Math.min(finished + 1, total);
  const waitingForSibling = chain.pauseRequested && chain.jobs.some((j) => j.status === 'paused' && j.reason !== 'user');
  switch (chain.status) {
    case 'queued':
      return {
        label: 'queued',
        tone: 'waiting',
        title: chain.startAfter?.length
          ? `Starts after ${chain.startAfter.length} other ${chain.startAfter.length === 1 ? 'chain' : 'chains'}`
          : 'Starts when the chats in this repo are done',
      };
    case 'running':
      // Every job is over, so what runs now is the Pull Request delivery
      if (isDelivering(chain)) {
        return chain.ciStatus === 'pending'
          ? { label: 'CI', tone: 'running', title: 'All jobs done; waiting for CI checks on the Pull Request' }
          : { label: 'PR', tone: 'running', title: 'All jobs done; opening the Pull Request' };
      }
      if (chain.waitingForChat && runningCount === 0) {
        return {
          label: `${current}/${total} waiting`,
          tone: 'waiting',
          title: `Job ${current} of ${total} waiting for another chat in this folder to finish`,
        };
      }
      if (runningCount > 1) {
        return {
          label: `${runningCount} parallel · ${finished}/${total}`,
          tone: 'running',
          title: chain.pauseRequested
            ? waitingForSibling
              ? `${runningCount} jobs running in parallel (${finished} of ${total} done); the chain pauses after they finish`
              : `${runningCount} jobs running in parallel (${finished} of ${total} done); pausing`
            : `${runningCount} jobs running in parallel (${finished} of ${total} done)`,
        };
      }
      return {
        label: `${current}/${total}`,
        tone: 'running',
        title: chain.pauseRequested
          ? waitingForSibling
            ? `Job ${current} of ${total} running; the chain pauses after it`
            : `Job ${current} of ${total} running; pausing`
          : `Job ${current} of ${total} running`,
      };
    case 'waiting':
      return {
        label: runningCount > 1 ? `${runningCount} parallel · waiting` : `${current}/${total} waiting`,
        tone: 'waiting',
        title:
          runningCount > 1
            ? `${runningCount} jobs running in parallel; one waits for an approval`
            : `Job ${current} of ${total} waits for an approval`,
      };
    case 'paused':
      return {
        label: 'paused',
        tone: 'paused',
        title: `Paused at job ${current} of ${total}${chain.pauseReason ? `: ${reasonLabel(chain.pauseReason)}` : ''}`,
      };
    case 'done':
      return { label: 'done', tone: 'done', title: `All ${total} jobs done` };
    case 'cancelled':
      return { label: 'cancelled', tone: 'cancelled', title: `Cancelled after ${finished} of ${total} jobs` };
  }
}

/** True while a `pr` chain with no job left pushes, opens its Pull Request or waits for CI. */
export function isDelivering(chain: JobChain): boolean {
  return (
    chain.status === 'running' &&
    chain.deliveryMode === 'pr' &&
    chain.jobs.every((j) => j.status === 'done' || j.status === 'skipped')
  );
}

/** Text split at its `https://` links, so they can be rendered as anchors (odd items are links). */
export function splitLinks(text: string): string[] {
  return text.split(/(https:\/\/[^\s)]*[^\s).,:;])/);
}

/** True while the job's own chat resolves (or is about to resolve) a merge conflict. */
export function isResolvingConflict(job: ChainJob): boolean {
  return Boolean(job.mergeConflict) && (job.status === 'running' || job.status === 'pending');
}

/**
 * The next job of a chain that can't start (or resume) yet because another chat is working in the
 * same folder (`chain.waitingForChat`). A job that never ran has no chat until then.
 */
export function heldBackJob(chain: JobChain): ChainJob | null {
  if (chain.status !== 'running' || !chain.waitingForChat) return null;
  if (chain.jobs.some((j) => j.status === 'running')) return null;
  const over = new Set(chain.jobs.filter((j) => j.status === 'done' || j.status === 'skipped').map((j) => j.id));
  const known = new Set(chain.jobs.map((j) => j.id));
  return (
    chain.jobs.find(
      (j) => j.status === 'pending' && (j.dependsOn ?? []).every((id) => over.has(id) || !known.has(id))
    ) ?? null
  );
}

export function jobStatusLabel(job: ChainJob, waitingForChat = false): string {
  if (isResolvingConflict(job)) return 'resolving merge conflict';
  if (waitingForChat && job.status === 'pending') return 'waiting for another chat';
  if (job.status === 'paused' && job.reason) return `paused: ${reasonLabel(job.reason)}`;
  if ((job.status === 'running' || job.status === 'pending') && (job.verifyAttempts ?? 0) > 0) {
    return `${job.status} (verify retry ${job.verifyAttempts})`;
  }
  return job.status;
}

/**
 * When `sessionId` is a job chat resumed by its chain that is currently held back because another
 * chat is working in the same folder (`chain.waitingForChat`), returns that chain and job.
 */
export function waitingChainJobForSession(
  chains: JobChain[],
  sessionId: string
): { chain: JobChain; job: ChainJob; jobNumber: number; total: number } | null {
  for (const chain of chains) {
    if (chain.status !== 'running' || !chain.waitingForChat) continue;
    if (chain.jobs.some((j) => j.status === 'running')) continue;
    const index = chain.jobs.findIndex(
      (j) => j.status === 'pending' && j.continueInChat && j.sessionId === sessionId
    );
    if (index >= 0) {
      return { chain, job: chain.jobs[index]!, jobNumber: index + 1, total: chain.jobs.length };
    }
  }
  return null;
}

/** Jobs the user can restart the chain from (paused chains only): any job that isn't finished. */
export function canResumeFrom(chain: JobChain, job: ChainJob): boolean {
  return chain.status === 'paused' && job.status !== 'done';
}

export function isActiveChain(chain: JobChain): boolean {
  return chain.status !== 'done' && chain.status !== 'cancelled';
}

/**
 * A summary note is a snapshot written when the chain stopped (paused, done or cancelled).
 * True when the live chain has moved on since then: it runs again, or changed after the note.
 */
export function chainMovedOnSinceNote(chain: JobChain, noteCreatedAt: number): boolean {
  if (chain.status === 'running' || chain.status === 'waiting') return true;
  return chain.updatedAt > noteCreatedAt + 5000;
}

/** Chain id of a summary note (`system` message with turn id `note_<chainId>_<time>`), else null. */
export function noteChainId(message: Pick<StoredMessage, 'role' | 'turnId'>): string | null {
  if (message.role !== 'system' || !message.turnId.startsWith('note_')) return null;
  const rest = message.turnId.slice('note_'.length);
  const cut = rest.lastIndexOf('_');
  return cut > 0 ? rest.slice(0, cut) : null;
}

/** The chain a chat runs for, as "job 2/4" (Activity board). Null when the chat isn't a chain job. */
export function chainJobOfSession(
  chains: JobChain[],
  sessionId: string
): { chain: JobChain; jobNumber: number; total: number; label: string } | null {
  for (const chain of chains) {
    const index = chain.jobs.findIndex((j) => j.sessionId === sessionId);
    if (index < 0) continue;
    const total = chain.jobs.length;
    return { chain, jobNumber: index + 1, total, label: `${chain.title} · job ${index + 1}/${total}` };
  }
  return null;
}

export interface AttachedChain {
  chain: JobChain;
  sessions: Session[];
}

export type SidebarItem =
  | { kind: 'session'; session: Session; chains: AttachedChain[] }
  | { kind: 'chain'; chain: JobChain; sessions: Session[] };

/** Stable sidebar order within a workspace: lowest `sortOrder` on top, newest `updatedAt` as tie-breaker. */
export function sortSessionsForSidebar(sessions: Session[]): Session[] {
  return [...sessions].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || b.updatedAt - a.updatedAt);
}

/**
 * Sidebar rows for one workspace: each job chain is tied directly under its source (main) chat,
 * with its child job chats in job order, so updating a job never detaches the chain from its main chat.
 * When a chain's source chat is absent (e.g. deleted), it falls back to a standalone chain group where
 * its first visible job sits (or on top if active with no chats yet). Finished chains with no remaining
 * chats are left out. With `workspaceId`, only that group's chains count.
 */
export function groupSidebarSessions(sessions: Session[], allChains: JobChain[], workspaceId?: string | null): SidebarItem[] {
  const chains = workspaceId ? allChains.filter((c) => c.workspaceId === workspaceId) : allChains;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const chainByJobSession = new Map<string, JobChain>();
  for (const chain of chains) {
    for (const job of chain.jobs) if (job.sessionId) chainByJobSession.set(job.sessionId, chain);
  }

  const chatsOf = (chain: JobChain): Session[] =>
    chain.jobs
      .map((j) => (j.sessionId ? byId.get(j.sessionId) : undefined))
      .filter((s, i, all): s is Session => Boolean(s) && all.indexOf(s) === i);

  const attachedBySource = new Map<string, AttachedChain[]>();
  const attachedChainIds = new Set<string>();
  const standaloneTop: SidebarItem[] = [];

  for (const chain of chains) {
    const chats = chatsOf(chain);
    if (chats.length === 0 && !isActiveChain(chain)) continue;
    const srcId = chain.sourceSessionId;
    if (srcId && byId.has(srcId) && !chainByJobSession.has(srcId)) {
      const list = attachedBySource.get(srcId) ?? [];
      list.push({ chain, sessions: chats });
      attachedBySource.set(srcId, list);
      attachedChainIds.add(chain.id);
    } else if (chats.length === 0) {
      standaloneTop.push({ kind: 'chain', chain, sessions: [] });
    }
  }

  const items: SidebarItem[] = [];
  const placedStandalone = new Set<string>();
  for (const session of sessions) {
    const ownerChain = chainByJobSession.get(session.id);
    if (ownerChain) {
      if (attachedChainIds.has(ownerChain.id) || placedStandalone.has(ownerChain.id)) continue;
      placedStandalone.add(ownerChain.id);
      items.push({ kind: 'chain', chain: ownerChain, sessions: chatsOf(ownerChain) });
      continue;
    }
    items.push({ kind: 'session', session, chains: attachedBySource.get(session.id) ?? [] });
  }
  return [...standaloneTop, ...items];
}

/** Chain whose progress pill is shown on the main chat row (prefers the latest active chain, else newest). */
export function primaryAttachedChain(chains: AttachedChain[]): JobChain | null {
  if (chains.length === 0) return null;
  for (let i = chains.length - 1; i >= 0; i--) {
    if (isActiveChain(chains[i]!.chain)) return chains[i]!.chain;
  }
  return chains[chains.length - 1]!.chain;
}

export function sidebarItemKey(item: SidebarItem): string {
  return item.kind === 'session' ? item.session.id : `chain:${item.chain.id}`;
}

export function sidebarItemSessionIds(item: SidebarItem): string[] {
  if (item.kind === 'session') {
    return [item.session.id, ...item.chains.flatMap((c) => c.sessions.map((s) => s.id))];
  }
  return item.sessions.map((s) => s.id);
}

/**
 * Reorders top-level sidebar items within a workspace and returns the flattened session ids
 * (main chats followed by their attached chain jobs) for `PUT /api/sessions/order`.
 * Returns null when the drop is a no-op or either item isn't found.
 */
export function reorderSidebarSessionIds(
  items: SidebarItem[],
  movedKey: string,
  targetKey: string,
  after: boolean
): string[] | null {
  if (movedKey === targetKey) return null;
  const movedItem = items.find((i) => sidebarItemKey(i) === movedKey);
  if (!movedItem) return null;
  const rest = items.filter((i) => sidebarItemKey(i) !== movedKey);
  const targetIndex = rest.findIndex((i) => sidebarItemKey(i) === targetKey);
  if (targetIndex < 0) return null;
  rest.splice(targetIndex + (after ? 1 : 0), 0, movedItem);
  return rest.flatMap(sidebarItemSessionIds);
}

/** localStorage key for the ids of job chains whose chats are hidden in the sidebar. */
export const COLLAPSED_CHAINS_STORAGE_KEY = 'local_code.collapsedChains';

/** Reads the stored collapsed chain ids; anything malformed counts as none collapsed. */
export function parseCollapsedChains(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Collapses an expanded chain or expands a collapsed one. */
export function toggleCollapsedChain(ids: string[], chainId: string): string[] {
  return ids.includes(chainId) ? ids.filter((id) => id !== chainId) : [...ids, chainId];
}

/** Initial fallback picker: two other cloud agents, then the local model. */
export function defaultFallbackAgents(current: SessionBackend): ChainFallbackAgent[] {
  const cloud: SessionBackend[] = ['claude-code', 'antigravity', 'codex'];
  const picks: SessionBackend[] = [...cloud.filter((b) => b !== current).slice(0, 2), 'lmstudio'];
  return picks.map((backend) => ({ backend, model: null }));
}

export const AGENT_LABELS: Record<SessionBackend, string> = {
  lmstudio: 'Local model',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

export const EFFORT_OPTIONS: { value: ThinkingMode; label: string }[] = [
  { value: 'default', label: 'Effort: default' },
  { value: 'none', label: 'Effort: lowest' },
  { value: 'low', label: 'Effort: low' },
  { value: 'medium', label: 'Effort: medium' },
  { value: 'high', label: 'Effort: high' },
  { value: 'xhigh', label: 'Effort: extra high' },
  { value: 'max', label: 'Effort: max' },
];

export const APPROVAL_LABELS: Record<ApprovalMode, string> = {
  ask: 'Ask',
  'auto-edit': 'Auto-Edit',
  'auto-all': 'Auto-All',
};

// ---- Queued chains: start after other chains ----

/** Workspaces sharing a GitHub repo with `workspaceId` (itself included), as the daemon groups them. */
export function repoWorkspaceIds(workspaces: Array<{ id: string; repoFullName?: string | null }>, workspaceId: string): Set<string> {
  const ids = new Set([workspaceId]);
  const repo = workspaces.find((w) => w.id === workspaceId)?.repoFullName?.toLowerCase();
  if (!repo) return ids;
  for (const w of workspaces) if (w.repoFullName?.toLowerCase() === repo) ids.add(w.id);
  return ids;
}

const unfinishedChain = (c: JobChain) => c.status !== 'done' && c.status !== 'cancelled';

/**
 * Chains a new chain of the workspace can start after, oldest first. Ticked unless paused for good,
 * so an old abandoned chain doesn't block the queue.
 */
export function chainsToStartAfter(
  chains: JobChain[],
  workspaces: Array<{ id: string; repoFullName?: string | null }>,
  workspaceId: string
): Array<{ chain: JobChain; ticked: boolean }> {
  const group = repoWorkspaceIds(workspaces, workspaceId);
  return chains
    .filter((c) => group.has(c.workspaceId) && unfinishedChain(c))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((chain) => ({ chain, ticked: chain.status !== 'paused' || (chain.autoResume && Boolean(chain.resumeAt)) }));
}

/** The unfinished chains a queued chain still waits for. */
export function chainsAhead(chains: JobChain[], chain: JobChain): JobChain[] {
  return chains.filter((c) => chain.startAfter?.includes(c.id) && unfinishedChain(c));
}

/** Warning for cancelling or deleting `chain` when queued chains wait for nothing else, else null. */
export function releasedChainsWarning(chains: JobChain[], chain: JobChain): string | null {
  if (!unfinishedChain(chain)) return null;
  const released = chains.filter((c) => {
    if (c.status !== 'queued' || !c.startAfter?.includes(chain.id)) return false;
    return chainsAhead(chains, c).every((other) => other.id === chain.id);
  });
  if (released.length === 0) return null;
  const names = released.map((c) => `"${c.title}"`).join(', ');
  return `This lets the queued ${released.length === 1 ? 'chain' : 'chains'} ${names} start.`;
}

export type McpServerLike = Pick<
  McpServerConfig,
  'id' | 'name' | 'command' | 'args' | 'url' | 'enabled'
>;

const WEB_BROWSING_MCP_PATTERN =
  /\b(?:playwright|puppeteer|selenium|webdriver|browser|browserbase|browser-use|chrome-devtools|devtools|fetch|firecrawl|crawl4ai|exa|tavily|brave-search|web-?search|web-?fetch|scraping)\b/i;

/**
 * Returns display names of enabled web-browsing MCP servers referenced by `mcpIds`
 * (matching id, name, command, args, or URL) so Run as chain can show a subtle
 * non-blocking notice when paired with `auto-all`.
 */
export function findWebBrowsingMcpNames(mcpIds: string[], servers: McpServerLike[]): string[] {
  if (mcpIds.length === 0 || servers.length === 0) return [];
  const selected = new Set(mcpIds);
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    if (!server.enabled || !selected.has(server.id)) continue;
    const haystack = [
      server.id,
      server.name,
      server.command ?? '',
      ...(server.args ?? []),
      server.url ?? '',
    ].join(' ');
    if (!WEB_BROWSING_MCP_PATTERN.test(haystack)) continue;
    const label = server.name.trim() || server.id;
    if (seen.has(label)) continue;
    seen.add(label);
    matched.push(label);
  }
  return matched;
}

/**
 * Returns enabled web-browsing MCP display names used by any ticked `auto-all`
 * job draft, or an empty array when no notice should be shown.
 */
export function autoAllWebBrowsingMcpNames(
  drafts: Array<Pick<JobDraft, 'selected' | 'approvalMode' | 'enabledMcpServers'>>,
  servers: McpServerLike[]
): string[] {
  const mcpIds = new Set<string>();
  for (const d of drafts) {
    if (!d.selected || d.approvalMode !== 'auto-all') continue;
    for (const id of d.enabledMcpServers) mcpIds.add(id);
  }
  return findWebBrowsingMcpNames([...mcpIds], servers);
}
