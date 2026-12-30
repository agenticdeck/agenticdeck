import crypto from 'node:crypto';
import { redactSecrets, type AuditBundle, type AuditEvent, type AuditEventType } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';

export const AUDIT_BUNDLE_VERSION = 1;
const MAX_STRING_LENGTH = 800;
const MAX_PROMPT_EXCERPT = 200;
const MAX_ARRAY_ITEMS = 200;
/** Object keys whose text value is a secret whatever it looks like. */
const SECRET_KEY = /(?:api[_-]?key|access[_-]?key|token|secret|password|passwd|cookie|authorization)$/i;

export interface RecordAuditEventInput {
  ts?: number;
  workspaceId?: string | null;
  sessionId?: string | null;
  chainId?: string | null;
  turnId?: string | null;
  eventType: AuditEventType;
  actor: string;
  details?: Record<string, unknown>;
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Recursively redacts secrets and bounds string lengths before persisting audit event details. */
export function redactAuditValue(value: unknown, maxStringLen = MAX_STRING_LENGTH, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const clean = redactSecrets(value);
    return clean.length > maxStringLen ? `${clean.slice(0, maxStringLen)}…` : clean;
  }
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactAuditValue(item, maxStringLen, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = typeof v === 'string' && v && SECRET_KEY.test(k) ? '[redacted]' : redactAuditValue(v, maxStringLen, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Hashes a prompt and returns a redacted short excerpt suitable for audit logs. */
export function formatPromptSummary(prompt: string): { promptSha256: string; promptExcerpt: string } {
  const promptSha256 = sha256Hex(prompt);
  const singleLine = prompt.replace(/\s+/g, ' ').trim();
  const redacted = redactSecrets(singleLine);
  const promptExcerpt =
    redacted.length > MAX_PROMPT_EXCERPT ? `${redacted.slice(0, MAX_PROMPT_EXCERPT)}…` : redacted;
  return { promptSha256, promptExcerpt };
}

/**
 * Appends a redacted structured event to the local `audit_events` table.
 * Never throws so audit logging cannot disrupt a running turn or job chain.
 */
export function recordAuditEvent(db: LocalCodeDatabase, input: RecordAuditEventInput): AuditEvent | null {
  try {
    const sanitized = (redactAuditValue(input.details ?? {}) ?? {}) as Record<string, unknown>;
    return db.appendAuditEvent({
      ts: input.ts ?? Date.now(),
      workspaceId: input.workspaceId ?? null,
      sessionId: input.sessionId ?? null,
      chainId: input.chainId ?? null,
      turnId: input.turnId ?? null,
      eventType: input.eventType,
      actor: input.actor,
      details: sanitized,
    });
  } catch {
    return null;
  }
}

function escapeCell(value: unknown): string {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '—';
}

function formatTokens(usage: unknown): string {
  if (!usage || typeof usage !== 'object') return '—';
  const u = usage as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof u.inputTokens === 'number') parts.push(`${u.inputTokens.toLocaleString('en-US')} in`);
  if (typeof u.outputTokens === 'number') parts.push(`${u.outputTokens.toLocaleString('en-US')} out`);
  if (typeof u.costUsd === 'number') parts.push(`$${u.costUsd.toFixed(4)}`);
  return parts.length > 0 ? parts.join(' · ') : '—';
}

function bundlePayloadHash(
  version: number,
  scope: { sessionId?: string; chainId?: string },
  events: AuditEvent[],
  summaryMarkdown: string
): string {
  return sha256Hex(JSON.stringify({ version, scope, events, summaryMarkdown }));
}

/** Builds a concise, PR/CI-ready Markdown summary of a sequence of audit events. */
export function renderAuditSummaryMarkdown(
  scope: { sessionId?: string; chainId?: string },
  events: AuditEvent[],
  generatedAt: string
): string {
  const scopeLabel = scope.chainId
    ? `Chain \`${scope.chainId}\`${scope.sessionId ? ` (session \`${scope.sessionId}\`)` : ''}`
    : scope.sessionId
      ? `Session \`${scope.sessionId}\``
      : 'All events';

  const lines: string[] = [
    '## AgenticDeck Audit Summary',
    '',
    `- **Scope:** ${scopeLabel}`,
    `- **Events:** ${events.length}`,
    `- **Generated:** ${generatedAt}`,
    '',
  ];

  if (events.length === 0) {
    lines.push('_No audit events recorded for this scope._');
    return lines.join('\n');
  }

  const turns = new Map<string, { actor: string; model?: string; approval?: string; outcome?: string; tokens?: string }>();
  const toolCalls: AuditEvent[] = [];
  const approvals: AuditEvent[] = [];
  const gates: AuditEvent[] = [];
  const commits: AuditEvent[] = [];
  const chainEvents: AuditEvent[] = [];

  for (const ev of events) {
    const d = ev.details;
    switch (ev.eventType) {
      case 'turn_start': {
        const key = ev.turnId ?? `ev-${ev.id}`;
        turns.set(key, {
          actor: String(d.agent ?? ev.actor),
          model: typeof d.model === 'string' && d.model ? d.model : undefined,
          approval: typeof d.approvalMode === 'string' ? d.approvalMode : undefined,
        });
        break;
      }
      case 'turn_end': {
        const key = ev.turnId ?? `ev-${ev.id}`;
        const prev = turns.get(key) ?? { actor: ev.actor };
        turns.set(key, {
          ...prev,
          model: prev.model ?? (typeof d.model === 'string' && d.model ? d.model : undefined),
          outcome: typeof d.outcome === 'string' ? d.outcome : 'unknown',
          tokens: formatTokens(d.tokenUsage),
        });
        break;
      }
      case 'tool_call':
        if (d.phase === 'approval_decision') approvals.push(ev);
        else toolCalls.push(ev);
        break;
      case 'verify_gate':
        gates.push(ev);
        break;
      case 'git_commit':
        commits.push(ev);
        break;
      case 'chain_pause':
      case 'chain_done':
        chainEvents.push(ev);
        break;
    }
  }

  if (turns.size > 0) {
    lines.push('### Turns', '', '| Turn | Agent | Model | Approval | Outcome | Tokens |', '| --- | --- | --- | --- | --- | --- |');
    for (const [id, t] of turns) {
      lines.push(
        `| \`${escapeCell(id)}\` | ${escapeCell(t.actor)} | ${escapeCell(t.model)} | ${escapeCell(t.approval)} | ${escapeCell(t.outcome)} | ${escapeCell(t.tokens)} |`
      );
    }
    lines.push('');
  }

  if (toolCalls.length > 0 || approvals.length > 0) {
    lines.push(
      '### Tool Calls & Approvals',
      '',
      `- **Tool calls:** ${toolCalls.length}`,
      `- **Approval decisions:** ${approvals.length}`,
      ''
    );
    const denied = approvals.filter((a) => a.details.approved === false);
    if (denied.length > 0) lines.push(`- **Denied approvals:** ${denied.length}`);
    const blocked = toolCalls.filter((c) => c.details.ruleOutcome === 'deny');
    if (blocked.length > 0) lines.push(`- **Blocked by deny rules:** ${blocked.length}`);
    if (denied.length > 0 || blocked.length > 0) lines.push('');
  }

  if (gates.length > 0) {
    lines.push('### Verification Gates', '', '| Command | Exit code | Retries | Result |', '| --- | --- | --- | --- |');
    for (const g of gates) {
      const d = g.details;
      const result = d.ok ? 'pass' : d.timedOut ? 'timeout' : 'fail';
      lines.push(
        `| \`${escapeCell(d.command)}\` | ${escapeCell(d.exitCode)} | ${escapeCell(d.retryCount)} | ${result} |`
      );
    }
    lines.push('');
  }

  if (commits.length > 0) {
    lines.push('### Git Commits', '', '| Branch | Commit | Files | Source |', '| --- | --- | --- | --- |');
    for (const c of commits) {
      const d = c.details;
      const sha = typeof d.commitSha === 'string' ? d.commitSha.slice(0, 7) : '—';
      lines.push(`| ${escapeCell(d.branch)} | \`${sha}\` | ${escapeCell(d.changedFileCount)} | ${escapeCell(d.source ?? 'auto_sync')} |`);
    }
    lines.push('');
  }

  if (chainEvents.length > 0) {
    lines.push('### Chain Events', '');
    for (const ce of chainEvents) {
      const d = ce.details;
      const reason = typeof d.reason === 'string' ? ` (${d.reason})` : '';
      const msg = typeof d.message === 'string' && d.message ? `: ${d.message}` : '';
      lines.push(`- **${ce.eventType}**${reason}${msg}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

/**
 * Builds an exportable JSON + Markdown audit bundle with a SHA-256 integrity manifest.
 */
export function buildAuditBundle(
  db: LocalCodeDatabase,
  input: { sessionId?: string; chainId?: string }
): AuditBundle {
  const scope: { sessionId?: string; chainId?: string } = {};
  if (input.sessionId) scope.sessionId = input.sessionId;
  if (input.chainId) scope.chainId = input.chainId;
  const events =
    scope.sessionId || scope.chainId
      ? db.listAuditEvents({ sessionId: scope.sessionId, chainId: scope.chainId, order: 'asc' })
      : [];
  const generatedAt = new Date().toISOString();
  const summaryMarkdown = renderAuditSummaryMarkdown(scope, events, generatedAt);
  const sha256 = bundlePayloadHash(AUDIT_BUNDLE_VERSION, scope, events, summaryMarkdown);
  return {
    manifest: {
      version: AUDIT_BUNDLE_VERSION,
      generatedAt,
      sha256,
      scope,
      eventCount: events.length,
    },
    events,
    summaryMarkdown,
  };
}

/** Verifies that an exported audit bundle's manifest SHA-256 matches its contents. */
export function verifyAuditBundleSha256(bundle: AuditBundle): boolean {
  const expected = bundlePayloadHash(
    bundle.manifest.version,
    bundle.manifest.scope,
    bundle.events,
    bundle.summaryMarkdown
  );
  return bundle.manifest.sha256 === expected;
}
