import {
  evaluatePermission,
  runGit,
  toolTargets,
  type AgentEvent,
  type PermissionRule,
  type Session,
  type TurnUsage,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { formatPromptSummary, recordAuditEvent, type RecordAuditEventInput } from './audit-log.js';

interface OpenTurn {
  /** Tool call ids already recorded (a runner may announce one call twice). */
  calls: Set<string>;
  /** Approval id → the call it asks about. */
  approvals: Map<string, { toolName: string; targets: ReturnType<typeof toolTargets> }>;
  usage?: TurnUsage;
}

type GitSync = Extract<AgentEvent, { type: 'git_sync' }>;

/** Files a commit changed (against its first parent, so merges and root commits work too). */
async function commitFiles(cwd: string, sha: string): Promise<string[]> {
  return runGit(['show', '-m', '--first-parent', '--name-only', '--format=', sha], { cwd })
    .then((r) => r.stdout.split('\n').map((l) => l.trim()).filter(Boolean))
    .catch(() => []);
}

function modelOf(session: Session): string | null {
  return (
    { lmstudio: session.modelId, 'claude-code': session.claudeModel, antigravity: session.antigravityModel, codex: session.codexModel }[
      session.backend
    ] ?? null
  );
}

function ruleSummary(rule: PermissionRule): Record<string, unknown> {
  return { id: rule.id, kind: rule.kind, pattern: rule.pattern, action: rule.action };
}

/**
 * Turns SessionManager's event stream into audit events. Observing never throws and never
 * changes a turn.
 */
export class AuditRecorder {
  private readonly turns = new Map<string, OpenTurn>();

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly chainIdFor: (sessionId: string) => string | null
  ) {}

  observe(event: AgentEvent): void {
    try {
      this.handle(event);
    } catch {
      // Auditing must not break a turn
    }
  }

  /** Records a commit AgenticDeck made for a chat (turn-end auto sync, rejected review change). */
  async gitCommit(cwd: string, sync: GitSync): Promise<void> {
    if (!sync.commitSha) return;
    const changedFiles = await commitFiles(cwd, sync.commitSha);
    try {
      this.record(sync.sessionId, sync.turnId, 'git_commit', 'agenticdeck', {
        branch: sync.branch,
        commitSha: sync.commitSha,
        status: sync.status,
        source: 'auto_sync',
        changedFiles,
        changedFileCount: changedFiles.length,
      });
    } catch {
      // Auditing must not break a turn
    }
  }

  private record(
    sessionId: string,
    turnId: string,
    eventType: RecordAuditEventInput['eventType'],
    actor: string,
    details: Record<string, unknown>,
    session = this.db.getSession(sessionId)
  ): void {
    recordAuditEvent(this.db, {
      workspaceId: session?.workspaceId ?? null,
      sessionId,
      chainId: this.chainIdFor(sessionId),
      turnId: turnId || null,
      eventType,
      actor,
      details,
    });
  }

  private open(turnId: string): OpenTurn {
    let turn = this.turns.get(turnId);
    if (!turn) this.turns.set(turnId, (turn = { calls: new Set(), approvals: new Map() }));
    return turn;
  }

  private context(sessionId: string): { session: Session; workspace: Workspace } | null {
    const session = this.db.getSession(sessionId);
    const workspace = session ? this.db.getWorkspace(session.workspaceId) : null;
    return session && workspace ? { session, workspace } : null;
  }

  private handle(event: AgentEvent): void {
    switch (event.type) {
      case 'turn_start': {
        const ctx = this.context(event.sessionId);
        if (!ctx) return;
        const { session, workspace } = ctx;
        this.open(event.turnId);
        this.record(
          session.id,
          event.turnId,
          'turn_start',
          session.backend,
          {
            agent: session.backend,
            model: modelOf(session),
            approvalMode: session.approvalMode,
            planFirst: session.planFirst === true,
            workspaceTrusted: Boolean(workspace.trusted),
            sandboxMode: workspace.sandboxMode ?? 'off',
            sandboxAllowNetwork: Boolean(workspace.sandboxAllowNetwork),
            sandboxExtraReadOnlyPaths: workspace.sandboxExtraReadOnlyPaths ?? [],
            baselineSafety: workspace.baselineSafetyEnabled !== false,
            ...formatPromptSummary(event.userMessage.content),
          },
          session
        );
        return;
      }
      case 'tool_call_start': {
        const turn = this.open(event.turnId);
        if (turn.calls.has(event.toolCall.id)) return;
        turn.calls.add(event.toolCall.id);
        const ctx = this.context(event.sessionId);
        if (!ctx) return;
        const { session, workspace } = ctx;
        const { name, arguments: args } = event.toolCall;
        // Re-evaluated here from the same rules the agent's permission check uses
        const verdict = evaluatePermission(
          this.db.getPermissionRules(workspace.id),
          name,
          args,
          session.worktreePath || workspace.path,
          { baselineSafety: workspace.baselineSafetyEnabled !== false }
        );
        this.record(
          session.id,
          event.turnId,
          'tool_call',
          session.backend,
          {
            toolCallId: event.toolCall.id,
            tool: name,
            ...toolTargets(name, args),
            riskLevel: event.riskLevel,
            ruleOutcome: verdict.verdict,
            ...(verdict.verdict === 'deny' ? { rules: [ruleSummary(verdict.rule)] } : {}),
            ...(verdict.verdict === 'allow' ? { rules: verdict.rules.map(ruleSummary) } : {}),
            ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
          },
          session
        );
        return;
      }
      case 'tool_approval_required': {
        const { approvalId, toolCall } = event.request;
        this.open(event.turnId).approvals.set(approvalId, {
          toolName: toolCall.name,
          targets: toolTargets(toolCall.name, toolCall.arguments),
        });
        return;
      }
      case 'tool_approval_resolved': {
        const asked = this.open(event.turnId).approvals.get(event.approvalId);
        const { decision } = event;
        this.record(event.sessionId, event.turnId, 'tool_call', 'user', {
          phase: 'approval_decision',
          approvalId: event.approvalId,
          ...(asked ? { tool: asked.toolName, ...asked.targets } : {}),
          approved: decision.approved,
          ...(decision.feedback ? { feedback: decision.feedback } : {}),
          ...(decision.rememberPermission ? { rememberPermission: true } : {}),
          ...(decision.upgradeMode ? { upgradeMode: decision.upgradeMode } : {}),
        });
        return;
      }
      case 'turn_usage':
        this.open(event.turnId).usage = event.usage;
        return;
      case 'turn_complete':
      case 'turn_error': {
        const usage = this.turns.get(event.turnId)?.usage;
        this.turns.delete(event.turnId);
        const session = this.db.getSession(event.sessionId);
        if (!session) return;
        this.record(
          session.id,
          event.turnId,
          'turn_end',
          session.backend,
          {
            outcome: event.type === 'turn_error' ? 'error' : event.status,
            model: modelOf(session),
            tokenUsage: usage ?? null,
            ...(event.type === 'turn_error' ? { error: event.error, reason: event.details?.reason ?? null } : {}),
          },
          session
        );
        return;
      }
    }
  }
}
