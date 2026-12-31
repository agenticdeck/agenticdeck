/** Pure formatting, grouping and action helpers of the Activity and Dashboard tabs. */
import type { PlanAttentionSummary } from '../../../core/src/plans/views';
import type {
  ActivityEntry,
  Forecast,
  ForecastAgentLoad,
  ForecastBlockedItem,
  ForecastBlockReason,
  ForecastConfidence,
  ForecastItem,
  ForecastKind,
  ForecastRange,
  ChainPlanLink,
  JobChain,
  SessionBackend,
  UsageResponse,
  UsageWindow,
  Workspace,
} from '../types';
import { AGENT_LABELS, chainJobOfSession, defaultFallbackAgents } from './job-chains';
import {
  expireUsageWindows,
  formatReset,
  formatResetShort,
  isFiveHourWindow,
  isWeeklyWindow,
  sortUsageWindows,
} from './usage-windows';

// ---- Formatting ----

/** "<1m", "25m", "1h 20m", "2d 3h". */
export function formatDuration(ms: number): string {
  const mins = Math.round(Math.max(0, ms) / 60_000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return mins % 60 ? `${hours}h ${mins % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Clock time, with the weekday when it isn't today. */
export function formatClock(ts: number, now = Date.now()): string {
  const date = new Date(ts);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(undefined, {
    ...(sameDay ? {} : { weekday: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "25m – 40m" (one value when both ends read the same). */
export function formatSpan(earliestMs: number, latestMs: number): string {
  const a = formatDuration(earliestMs);
  const b = formatDuration(latestMs);
  return a === b ? a : `${a} – ${b}`;
}

/** A finish range as time from now and as clock time. */
export function formatFinish(range: ForecastRange, now = Date.now()): { relative: string; clock: string } {
  const from = formatClock(range.earliest, now);
  const to = formatClock(range.latest, now);
  return {
    relative: `in ${formatSpan(range.earliest - now, range.latest - now)}`,
    clock: from === to ? from : `${from} – ${to}`,
  };
}

export function basisLabel(sampleCount: number): string {
  if (sampleCount <= 0) return 'rough estimate';
  return `based on ${sampleCount} past run${sampleCount === 1 ? '' : 's'}`;
}

export const CONFIDENCE_LABELS: Record<ForecastConfidence, string> = {
  none: 'rough estimate',
  low: 'low confidence',
  medium: 'medium confidence',
  high: 'high confidence',
};

export const KIND_LABELS: Record<ForecastKind, string> = {
  turn: 'Chat',
  chain_job: 'Chain job',
  queued: 'Queued message',
  schedule: 'Scheduled',
};

export const BLOCK_LABELS: Record<ForecastBlockReason, string> = {
  approval: 'Waiting for approval',
  paused: 'Paused',
  terminal: 'Open in a terminal',
  waiting: 'Blocked',
  limit: 'Usage limit',
};

export function planProgressLabel(plan: { done: number; total: number } | undefined): string | null {
  return plan && plan.total > 0 ? `${plan.done}/${plan.total} steps` : null;
}

export function workspaceName(workspaces: Workspace[], id: string): string {
  const w = workspaces.find((x) => x.id === id);
  return w ? w.displayName || w.name : 'Workspace';
}

// ---- Needs attention ----

export type AttentionCard =
  | {
      kind: 'approval';
      key: string;
      sessionId: string;
      title: string;
      detail: string;
      chain: JobChain | null;
      /** Other work that can't start until this is answered. */
      behind: number;
    }
  | {
      kind: 'chain';
      key: string;
      sessionId: string | null;
      title: string;
      detail: string;
      chain: JobChain;
      behind: number;
    }
  | {
      kind: 'plan';
      key: string;
      sessionId: null;
      title: string;
      detail: string;
      plan: PlanAttentionSummary;
      priority: 'blocking' | 'approval' | 'waiting';
    }
  | { kind: 'blocked'; key: string; sessionId: string | null; title: string; detail: string; planLink?: ChainPlanLink };

/** The chat to open for a paused chain: the paused job's, else the one it was started from. */
export function chainSessionId(chain: JobChain): string | null {
  const job = chain.jobs.find((j) => j.status === 'paused') ?? chain.jobs.find((j) => j.status === 'running');
  return job?.sessionId ?? chain.sourceSessionId;
}

function planAttentionPriority(item: PlanAttentionSummary): 'blocking' | 'approval' | 'waiting' {
  if (item.blockingCount > 0) return 'blocking';
  if (item.unapprovedCommandCount > 0) return 'approval';
  return 'waiting';
}

const PLAN_PRIORITY_RANK: Record<'blocking' | 'approval' | 'waiting', number> = {
  blocking: 0,
  approval: 1,
  waiting: 2,
};

/**
 * Chats waiting for approval, then paused (or pausing) chains, then plan attention items
 * (blocking first, then unapproved auto commands, then waiting Needs You), then other blocked work.
 * Blocked work of a listed chain or chat is counted on its card instead of repeated.
 */
export function attentionCards(
  entries: ActivityEntry[],
  chains: JobChain[],
  blocked: ForecastBlockedItem[],
  planAttention: PlanAttentionSummary[] = []
): AttentionCard[] {
  const cards: AttentionCard[] = [];
  const byChain = new Map<string, Extract<AttentionCard, { behind: number }>>();
  const bySession = new Map<string, Extract<AttentionCard, { behind: number }>>();

  for (const e of entries) {
    if (!e.waitingForApproval) continue;
    const chain = chainJobOfSession(chains, e.sessionId)?.chain ?? null;
    const card: AttentionCard = {
      kind: 'approval',
      key: `approval:${e.sessionId}`,
      sessionId: e.sessionId,
      title: e.title,
      detail: e.approvalTool ? `Waiting for approval: ${e.approvalTool}` : 'Waiting for approval',
      chain,
      behind: 0,
    };
    cards.push(card);
    bySession.set(e.sessionId, card);
    if (chain) byChain.set(chain.id, card);
  }

  const halted = chains
    .filter((c) => c.status === 'paused' || (c.pauseRequested && (c.status === 'running' || c.status === 'waiting')))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const chain of halted) {
    if (byChain.has(chain.id)) continue;
    const card: AttentionCard = {
      kind: 'chain',
      key: `chain:${chain.id}`,
      sessionId: chainSessionId(chain),
      title: chain.title,
      detail:
        chain.status === 'paused'
          ? chain.pauseMessage || `Paused (${(chain.pauseReason ?? 'user').replace(/_/g, ' ')})`
          : chain.jobs.some((j) => j.status === 'paused' && j.reason !== 'user')
            ? 'Pauses when the running job ends'
            : 'Pausing running jobs…',
      chain,
      behind: 0,
    };
    cards.push(card);
    byChain.set(chain.id, card);
  }

  const sortedPlans = [...planAttention].sort((a, b) => {
    const rankDiff = PLAN_PRIORITY_RANK[planAttentionPriority(a)] - PLAN_PRIORITY_RANK[planAttentionPriority(b)];
    if (rankDiff !== 0) return rankDiff;
    return b.updatedAt - a.updatedAt;
  });
  for (const plan of sortedPlans) {
    const priority = planAttentionPriority(plan);
    const title = plan.phaseTitle ? `${plan.planTitle} · ${plan.phaseId ?? ''} ${plan.phaseTitle}`.replace(/\s+/g, ' ').trim() : plan.planTitle;
    cards.push({
      kind: 'plan',
      key: `plan:${plan.workspaceId}:${plan.slug}:${plan.phaseId ?? 'all'}`,
      sessionId: null,
      title,
      detail: plan.reason,
      plan,
      priority,
    });
  }

  for (const item of blocked) {
    // Predicted usage limits have their own warning cards
    if (item.reason === 'limit') continue;
    const owner = (item.chainId ? byChain.get(item.chainId) : undefined) ?? (item.sessionId ? bySession.get(item.sessionId) : undefined);
    if (owner) {
      // The job or chat waiting for the approval is the card itself
      if (item.reason !== 'approval') owner.behind++;
      continue;
    }
    cards.push({
      kind: 'blocked',
      key: item.id,
      sessionId: item.sessionId,
      title: item.title,
      detail: item.message || BLOCK_LABELS[item.reason],
      planLink: chains.find((c) => c.id === item.chainId)?.planLink,
    });
  }
  return cards;
}

// ---- Chain actions (existing job chain API) ----

export type ChainAction = { type: 'pause' } | { type: 'resume' } | { type: 'autoResume'; on: boolean } | { type: 'fallback'; on: boolean };

export interface ChainActionClient {
  pauseJobChain(id: string): Promise<{ chain: JobChain }>;
  resumeJobChain(id: string): Promise<{ chain: JobChain }>;
  updateJobChain(
    id: string,
    patch: { autoResume?: boolean; allowAgentFallback?: boolean; fallbackAgents?: JobChain['fallbackAgents'] }
  ): Promise<{ chain: JobChain }>;
}

export function canPauseChain(chain: JobChain): boolean {
  if (chain.status !== 'running' && chain.status !== 'waiting') return false;
  if (!chain.pauseRequested) return true;
  // When a sibling failed, another job may still be finishing; let the user pause it now
  return chain.jobs.some((j) => j.status === 'paused' && j.reason !== 'user');
}

export function canResumeChain(chain: JobChain): boolean {
  return chain.status === 'paused';
}

/** Turning agent fallback on for a chain with no list picks the default agents, like the chain panel. */
export function fallbackPatch(chain: JobChain, on: boolean) {
  const current = chain.jobs.find((j) => j.status !== 'done' && j.status !== 'skipped');
  return {
    allowAgentFallback: on,
    ...(on && !chain.fallbackAgents.length
      ? { fallbackAgents: defaultFallbackAgents(current?.backend ?? chain.defaults.backend) }
      : {}),
  };
}

export function runChainAction(client: ChainActionClient, chain: JobChain, action: ChainAction): Promise<{ chain: JobChain }> {
  switch (action.type) {
    case 'pause':
      return client.pauseJobChain(chain.id);
    case 'resume':
      return client.resumeJobChain(chain.id);
    case 'autoResume':
      return client.updateJobChain(chain.id, { autoResume: action.on });
    case 'fallback':
      return client.updateJobChain(chain.id, fallbackPatch(chain, action.on));
  }
}

// ---- Planned work ----

export type PlanGrouping = 'workspace' | 'agent';

export interface PlanRow {
  id: string;
  title: string;
  kind: ForecastKind;
  backend: SessionBackend;
  workspaceId: string;
  sessionId: string | null;
  /** Null for blocked work: it has no finish time. */
  item: ForecastItem | null;
  blocked: ForecastBlockedItem | null;
}

export interface PlanGroup {
  key: string;
  label: string;
  /** Set for the group of a chain that belongs to a plan phase. */
  planLink?: ChainPlanLink;
  rows: PlanRow[];
}

/**
 * Running and planned work (queued messages and schedules due in 24 h included), then blocked
 * work, grouped by workspace and chain or by agent. Groups keep the order of their first row.
 */
export function groupPlanned(
  forecast: Pick<Forecast, 'items' | 'blocked'>,
  by: PlanGrouping,
  chains: JobChain[],
  workspaces: Workspace[]
): PlanGroup[] {
  const groups = new Map<string, PlanGroup>();
  const add = (row: PlanRow, chainId: string | null) => {
    let key: string;
    let label: string;
    if (by === 'agent') {
      key = row.backend;
      label = AGENT_LABELS[row.backend] ?? row.backend;
    } else {
      const [part, name] = chainId
        ? [`chain:${chainId}`, chains.find((c) => c.id === chainId)?.title ?? 'Job chain']
        : row.kind === 'queued'
          ? ['queued', 'Queued messages']
          : row.kind === 'schedule'
            ? ['schedule', 'Schedules']
            : ['turn', 'Chats'];
      key = `${row.workspaceId}|${part}`;
      label = `${workspaceName(workspaces, row.workspaceId)} · ${name}`;
    }
    const planLink = by === 'workspace' ? chains.find((c) => c.id === chainId)?.planLink : undefined;
    const group = groups.get(key) ?? { key, label, rows: [], ...(planLink ? { planLink } : {}) };
    group.rows.push(row);
    groups.set(key, group);
  };
  const base = (w: ForecastItem | ForecastBlockedItem) => ({
    id: w.id,
    title: w.title,
    kind: w.kind,
    backend: w.backend,
    workspaceId: w.workspaceId,
    sessionId: w.sessionId,
  });
  for (const item of forecast.items) add({ ...base(item), item, blocked: null }, item.chainId);
  for (const b of forecast.blocked) add({ ...base(b), item: null, blocked: b }, b.chainId);
  return [...groups.values()];
}

// ---- Timeline ----

/** Shortest block drawn, in percent of the axis, so short runs stay visible and clickable. */
export const MIN_BLOCK_PCT = 1.5;
const MIN_AHEAD_MS = 10 * 60_000;
const TICKS = 4;

export interface TimelineBlock {
  item: ForecastItem;
  left: number;
  width: number;
  /** Sub-row inside the lane, for work that runs at the same time. */
  row: number;
}

export interface TimelineLane {
  workspaceId: string;
  label: string;
  rows: number;
  blocks: TimelineBlock[];
}

export interface Timeline {
  start: number;
  end: number;
  nowPct: number;
  ticks: { at: number; pct: number }[];
  lanes: TimelineLane[];
}

/** One lane per workspace, blocks from their median start to their median end. */
export function buildTimeline(items: ForecastItem[], workspaces: Workspace[], now = Date.now()): Timeline | null {
  if (items.length === 0) return null;
  const end = Math.max(now + MIN_AHEAD_MS, ...items.map((i) => i.endAt.earliest));
  // A little of the past, so a long-running turn doesn't squeeze what is ahead
  const start = Math.max(Math.min(now, ...items.map((i) => i.startAt.earliest)), now - (end - now) * 0.25);
  const span = end - start;
  const pct = (t: number) => Math.min(100, Math.max(0, ((t - start) / span) * 100));

  const lanes = new Map<string, TimelineLane & { ends: number[] }>();
  for (const item of [...items].sort((a, b) => a.startAt.earliest - b.startAt.earliest)) {
    let lane = lanes.get(item.workspaceId);
    if (!lane) {
      lane = { workspaceId: item.workspaceId, label: workspaceName(workspaces, item.workspaceId), rows: 0, blocks: [], ends: [] };
      lanes.set(item.workspaceId, lane);
    }
    let left = pct(item.startAt.earliest);
    const width = Math.max(MIN_BLOCK_PCT, pct(item.endAt.earliest) - left);
    left = Math.min(left, 100 - width);
    const ends = lane.ends;
    let row = ends.findIndex((e) => e <= left + 0.001);
    if (row < 0) row = ends.length;
    ends[row] = left + width;
    lane.rows = ends.length;
    lane.blocks.push({ item, left, width, row });
  }

  return {
    start,
    end,
    nowPct: pct(now),
    ticks: Array.from({ length: TICKS + 1 }, (_, i) => ({ at: start + (span * i) / TICKS, pct: (100 * i) / TICKS })),
    lanes: [...lanes.values()].map(({ ends: _ends, ...lane }) => lane),
  };
}

// ---- Quota ----

export const QUOTA_AGENTS: SessionBackend[] = ['claude-code', 'codex', 'antigravity', 'lmstudio'];

export interface AgentQuota {
  backend: SessionBackend;
  label: string;
  /** Local models have no plan limits. */
  noQuota: boolean;
  windows: UsageWindow[];
  /** The window with the least headroom; null without data. */
  highest: UsageWindow | null;
  planned: number;
  blocked: number;
}

export interface QuotaOutlookLine {
  key: string;
  label: string;
  window: UsageWindow;
  /** Compact reset countdown ("45m", "3h", "3d"), or "" when unknown / already reset. */
  reset: string;
  title: string;
}

function highestWindow(windows: UsageWindow[]): UsageWindow | null {
  return windows.reduce<UsageWindow | null>((max, w) => (!max || w.usedPercent > max.usedPercent ? w : max), null);
}

/** Current plan usage per agent (windows past their reset show as 0%), with its planned work. */
export function quotaByAgent(usage: UsageResponse | null, agents: ForecastAgentLoad[], now = Date.now()): AgentQuota[] {
  const raw: Record<SessionBackend, UsageWindow[]> = {
    'claude-code': usage?.claude?.windows ?? [],
    codex: usage?.codex?.windows ?? [],
    antigravity: usage?.antigravity?.windows ?? [],
    lmstudio: [],
  };
  return QUOTA_AGENTS.map((backend) => {
    const windows = sortUsageWindows(expireUsageWindows(raw[backend], now));
    const load = agents.find((a) => a.backend === backend);
    return {
      backend,
      label: AGENT_LABELS[backend],
      noQuota: backend === 'lmstudio',
      windows,
      highest: highestWindow(windows),
      planned: load?.planned ?? 0,
      blocked: load?.blocked ?? 0,
    };
  });
}

function shortQuotaGroup(group: string): string {
  return group
    .replace(/\s+models\b/i, '')
    .replace(/\s+and\s+/i, '/')
    .replace(/\s*\/\s*/g, '/')
    .trim();
}

/**
 * Lines for the Activity tab's Quota outlook card: per agent (and per quota group
 * when an agent has multiple groups, such as Antigravity's Gemini vs Claude/GPT pools),
 * the highest 5-hour window (when present) and the highest remaining window (typically weekly).
 */
export function quotaOutlookLines(quota: AgentQuota[], now = Date.now()): QuotaOutlookLine[] {
  const lines: QuotaOutlookLine[] = [];
  for (const q of quota) {
    if (q.windows.length === 0) continue;
    const byGroup = new Map<string, UsageWindow[]>();
    for (const w of q.windows) {
      const list = byGroup.get(w.group);
      if (list) list.push(w);
      else byGroup.set(w.group, [w]);
    }
    const multiGroup = byGroup.size > 1;
    const agentPrefix = multiGroup && q.backend === 'antigravity' ? 'AGY' : q.label;

    for (const [group, windows] of byGroup) {
      const fiveHour = highestWindow(windows.filter((w) => isFiveHourWindow(w.label)));
      const other = highestWindow(windows.filter((w) => !isFiveHourWindow(w.label)));
      const groupPrefix = multiGroup ? `${agentPrefix} ${shortQuotaGroup(group)}` : q.label;
      const push = (suffix: string, window: UsageWindow) => {
        const fullReset = formatReset(window, now);
        lines.push({
          key: `${q.backend}:${group}:${suffix || 'other'}`,
          label: suffix ? `${groupPrefix} ${suffix}` : groupPrefix,
          window,
          reset: formatResetShort(window, now),
          title: fullReset ? `${window.group} · ${window.label} · ${fullReset}` : `${window.group} · ${window.label}`,
        });
      };
      if (fiveHour) push('5h', fiveHour);
      if (other) push(isWeeklyWindow(other.label) ? '7d' : '', other);
    }
  }
  return lines;
}

export function headroom(w: UsageWindow): number {
  return Math.max(0, 100 - w.usedPercent);
}

export function usageLevel(pct: number): 'ok' | 'warn' | 'danger' {
  return pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : 'ok';
}

/**
 * Antigravity quotas are only asked for when the window opens or on Refresh (each miss of the
 * daemon's cache runs `agy usage`): other refreshes keep the last answer.
 */
export function mergeUsage(prev: UsageResponse | null, next: UsageResponse, askedAntigravity: boolean): UsageResponse {
  if (askedAntigravity) return next;
  return { ...next, antigravity: prev?.antigravity ?? null, antigravityError: prev?.antigravityError };
}
