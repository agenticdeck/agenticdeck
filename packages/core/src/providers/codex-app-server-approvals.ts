import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluatePermission,
  suggestRuleForToolCall,
  toWorkspaceRelative,
  type PermissionVerdict,
} from '../permissions/permission-rules.js';
import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  PermissionRule,
  ToolRiskLevel,
} from '../types/index.js';
import type { CodexParams, CodexServerRequest } from './codex-app-server-client.js';

/** What `codex app-server` may do on its own, and the answers to everything it asks. */

export interface CodexThreadPolicy {
  approvalPolicy: 'untrusted' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
}

/**
 * The approval policy and sandbox of each mode (semantics read from openai/codex `rust-v0.180.0`,
 * `core/src/exec_policy.rs` and `core/src/safety.rs`).
 *
 * `untrusted` makes Codex ask before every command and every edit. That is what lets the deny rules
 * hold in all three modes: with `on-request`, Codex runs sandboxed commands and edits workspace files
 * without a request, so a deny rule would never see them. `CodexApprovals` then answers by itself
 * whatever the mode allows:
 * - `ask`: every command and edit gets a card. The sandbox is `workspace-write`, not `read-only`,
 *   because an approved command that hits the sandbox is asked about again and then runs with no
 *   sandbox at all; this way an approved build or test stays inside one.
 * - `auto-edit`: edits inside the workspace are accepted, commands get a card (as with local models).
 * - `auto-all`: everything is accepted, without a sandbox, except what a rule denies. Unlike
 *   `--dangerously-bypass-approvals-and-sandbox`, commands that Codex itself considers dangerous run
 *   too: with `never` it refuses them.
 * - read-only turn: `never` + `read-only`. Codex reads files with shell commands, so it has to run
 *   them unasked; the sandbox blocks writes and network, and whatever is asked anyway is declined.
 *
 * Still not asked about, in any mode:
 * - commands the user's own Codex rules allow (`~/.codex/rules`); those also skip the sandbox;
 * - MCP tools marked read-only, or approved in Codex's config (`auto-edit` and `auto-all` approve
 *   the configured servers, see `codexConfigOverrides`);
 * - input typed into a command that is already running, web searches, and the user's Codex hooks;
 * - in a read-only turn, commands that only read, so deny rules for commands don't hold there.
 *
 * `granular` would be finer, but it needs `experimentalApi`.
 */
export function codexThreadPolicy(mode: ApprovalMode, readOnly?: boolean): CodexThreadPolicy {
  if (readOnly) return { approvalPolicy: 'never', sandbox: 'read-only' };
  return { approvalPolicy: 'untrusted', sandbox: mode === 'auto-all' ? 'danger-full-access' : 'workspace-write' };
}

const SANDBOX_LEVEL: Record<string, number> = { readOnly: 0, workspaceWrite: 1, dangerFullAccess: 2 };
const WANTED_LEVEL = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 };

/**
 * Compares what the server says it applied with what was asked for: a managed config can override it.
 * Returns why the turn must not start, or null (stricter than asked is fine).
 */
export function codexPolicyMismatch(applied: CodexParams, wanted: CodexThreadPolicy): string | null {
  const sandbox = (applied.sandbox as { type?: string } | undefined)?.type ?? '';
  if ((SANDBOX_LEVEL[sandbox] ?? 3) > WANTED_LEVEL[wanted.sandbox]) return `it uses the sandbox "${sandbox || 'unknown'}"`;
  if (wanted.approvalPolicy === 'untrusted' && applied.approvalPolicy !== 'untrusted') {
    return `it uses the approval policy "${JSON.stringify(applied.approvalPolicy ?? 'unknown')}"`;
  }
  if (applied.approvalsReviewer !== 'user') return 'it sends approvals to another reviewer';
  return null;
}

/** Splits a command line the way a POSIX shell would; null when a quote is left open. */
function splitShellWords(command: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && /["\\$`\n]/.test(command[i + 1] ?? '')) word += command[++i]!;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? '') + (ch === '\\' && i + 1 < command.length ? command[++i]! : ch);
    }
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

/**
 * The script inside `/bin/bash -lc '…'`, as the shell will see it. Codex quotes its argument list
 * into one string, so only undoing the wrapper by pattern would leave escaped quotes in the text the
 * permission rules are matched against.
 */
export function codexShellScript(command: string): string {
  const words = splitShellWords(command);
  if (!words || words.length < 3) return command;
  const shell = words[0]!.split(/[\\/]/).pop()!;
  const isShell = /^(?:ba|z|da|k)?sh(?:\.exe)?$|^(?:pwsh|powershell)(?:\.exe)?$/i.test(shell);
  return isShell && /^-(?:l?c|Command)$/i.test(words[words.length - 2]!) ? words[words.length - 1]! : command;
}

/** Folders Codex keeps read-only inside a writable workspace; an approved edit there skips the sandbox. */
const PROTECTED_FOLDER = /(?:^|\/)\.(?:git|agents|codex|aws)(?:\/|$)/i;

/** Follows the links of the part of a path that exists. */
function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realPath(parent), path.basename(target));
  }
}

/** Workspace-relative names of a file: as written, and with its links followed (null = outside). */
function workspaceNames(workspacePath: string, file: string): { written: string | null; real: string | null } {
  const root = realPath(path.resolve(workspacePath));
  const abs = path.resolve(workspacePath, file);
  return {
    written: toWorkspaceRelative(workspacePath, abs) ?? toWorkspaceRelative(root, abs),
    real: toWorkspaceRelative(root, realPath(abs)),
  };
}

interface FileChange {
  path: string;
  kind: string;
  movePath?: string;
  diff: string;
}

type Answer = 'accept' | 'decline' | 'cancel';

interface Question {
  itemId: string;
  tool: string;
  args: Record<string, unknown>;
  risk: ToolRiskLevel;
  description: string;
  reason?: unknown;
  blockedPath?: string;
  verdict: PermissionVerdict['verdict'];
  /** Edits inside the workspace, accepted in `auto-edit`. */
  workspaceEdit?: boolean;
  /** Tools of the user's MCP servers, accepted in `auto-edit` like in `codex exec`. */
  mcpTool?: boolean;
  suggestedRule?: ApprovalRequest['suggestedRule'];
}

export interface CodexApprovalsOptions {
  sessionId: string;
  turnId: string;
  workspacePath: string;
  approvalMode: ApprovalMode;
  readOnly?: boolean;
  signal?: AbortSignal;
  requestApproval?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  getPermissionRules?: () => PermissionRule[];
  /** Built-in baseline safety deny rules (default: true). */
  baselineSafety?: boolean;
  onApprovalModeChange?: (mode: ApprovalMode) => void;
  onEvent: (event: AgentEvent) => void;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Every string in a value, e.g. the paths of a permission request. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : [];
}

export class CodexApprovals {
  private mode: ApprovalMode;
  /** File changes by item: the approval request itself doesn't say which files it is about. */
  private readonly fileChanges = new Map<string, FileChange[]>();

  constructor(private readonly options: CodexApprovalsOptions) {
    this.mode = options.approvalMode;
  }

  /** Remembers an announced file change; every item goes through here, subagents' included. */
  noteItem(threadId: unknown, rawItem: unknown): void {
    const item = record(rawItem);
    if (item.type !== 'fileChange' || !Array.isArray(item.changes)) return;
    this.fileChanges.set(
      `${String(threadId)}/${String(item.id)}`,
      item.changes.map((raw) => {
        const change = record(raw);
        const kind = record(change.kind);
        return {
          path: text(change.path),
          kind: text(kind.type) || 'update',
          movePath: text(kind.move_path) || undefined,
          diff: typeof change.diff === 'string' ? change.diff : '',
        };
      })
    );
  }

  /**
   * The result to answer a server request with; undefined refuses it. "For the session" answers and
   * rule changes are never sent: they would let Codex skip the rules checked here.
   */
  async answer(request: CodexServerRequest): Promise<unknown> {
    const { params } = request;
    switch (request.method) {
      case 'item/commandExecution/requestApproval':
        return { decision: await this.decide(this.commandQuestion(params), request) };
      case 'item/fileChange/requestApproval':
        return { decision: await this.decide(this.fileQuestion(params), request) };
      case 'item/permissions/requestApproval': {
        const granted = (await this.decide(this.permissionsQuestion(params), request)) === 'accept';
        const asked = record(params.permissions);
        return {
          permissions: granted
            ? {
                ...(asked.network ? { network: asked.network } : {}),
                ...(asked.fileSystem ? { fileSystem: asked.fileSystem } : {}),
              }
            : {},
          scope: 'turn',
        };
      }
      case 'mcpServer/elicitation/request': {
        const question = this.mcpQuestion(params);
        // Anything else an MCP server asks for (a form, a web page) can't be shown here
        const action = question ? await this.decide(question, request) : 'decline';
        return { action, content: null, _meta: null };
      }
      case 'item/tool/requestUserInput':
        return { answers: {} };
      case 'item/tool/call':
        return {
          contentItems: [{ type: 'inputText', text: 'AgenticDeck does not provide this tool.' }],
          success: false,
        };
      default:
        return undefined;
    }
  }

  private evaluate(tool: string, args: Record<string, unknown>): PermissionVerdict['verdict'] {
    return evaluatePermission(this.options.getPermissionRules?.(), tool, args, this.options.workspacePath, {
      baselineSafety: this.options.baselineSafety,
    }).verdict;
  }

  private commandQuestion(params: CodexParams): Question | null {
    const itemId = text(params.itemId);
    const network = record(params.networkApprovalContext);
    if (text(network.host)) {
      return {
        itemId,
        tool: 'WebFetch',
        args: { host: network.host, protocol: network.protocol },
        risk: 'network',
        description: `Codex wants network access to ${text(network.host)}`,
        reason: params.reason,
        verdict: 'none',
      };
    }
    const raw = text(params.command);
    // `humanCommand` needs a capability that isn't declared, so it should never come
    if (!raw || params.kind === 'humanCommand') return null;
    if (params.kind === 'writeStdin') {
      // Not a command of its own, so the rules for commands don't fit
      return {
        itemId,
        tool: 'Bash',
        args: { command: raw },
        risk: 'shell',
        description: 'Codex wants to type into a running command',
        reason: params.reason,
        verdict: 'none',
      };
    }
    const command = codexShellScript(raw);
    const args = { command, ...(text(params.cwd) ? { cwd: params.cwd } : {}) };
    return {
      itemId,
      tool: 'Bash',
      args,
      risk: 'shell',
      description: 'Codex wants to run a command',
      reason: params.reason,
      verdict: this.evaluate('Bash', { command: raw }) === 'deny' ? 'deny' : this.evaluate('Bash', args),
      suggestedRule: suggestRuleForToolCall('Bash', args, this.options.workspacePath) ?? undefined,
    };
  }

  private fileQuestion(params: CodexParams): Question {
    const { workspacePath } = this.options;
    const itemId = text(params.itemId);
    const changes = this.fileChanges.get(`${String(params.threadId)}/${itemId}`) ?? [];
    const files = changes.flatMap((c) => (c.movePath ? [c.path, c.movePath] : [c.path]));
    const names = files.map((file) => ({ file, ...workspaceNames(workspacePath, file) }));
    const known = files.length > 0 && files.every(Boolean);

    const verdicts = names.map(({ written, real }) => {
      const each = [written, real].filter((n) => n !== null).map((name) => this.evaluate('Edit', { file_path: name }));
      if (each.includes('deny')) return 'deny';
      return real !== null && each.every((v) => v === 'allow') ? 'allow' : 'none';
    });
    let verdict: Question['verdict'] = 'none';
    if (verdicts.includes('deny')) verdict = 'deny';
    else if (known && verdicts.every((v) => v === 'allow')) verdict = 'allow';
    // Files that can't be checked against the rules count as denied, if a rule could deny them
    if (!known && this.options.getPermissionRules?.().some((r) => r.kind === 'path' && r.action === 'deny')) {
      verdict = 'deny';
    }

    const outside = names.find(({ real }) => real === null);
    const guarded = names.find(({ written, real }) => [written, real].some((n) => n && PROTECTED_FOLDER.test(n)));
    const grantRoot = text(params.grantRoot);
    const args = {
      file_path: files[0] ?? '(unknown file)',
      ...(files.length > 1 ? { files } : {}),
      diff: changes.map((c) => c.diff).join('\n'),
    };
    return {
      itemId: `${itemId}_0`,
      tool: changes[0]?.kind === 'add' ? 'Write' : 'Edit',
      args,
      risk: 'write',
      description:
        files.length > 1 ? `Codex wants to change ${files.length} files` : `Codex wants to change ${args.file_path}`,
      reason: params.reason,
      blockedPath: grantRoot || outside?.file || guarded?.file,
      verdict,
      workspaceEdit: known && !outside && !guarded && !grantRoot,
      suggestedRule:
        files.length === 1 ? (suggestRuleForToolCall('Edit', args, workspacePath) ?? undefined) : undefined,
    };
  }

  private permissionsQuestion(params: CodexParams): Question {
    const asked = record(params.permissions);
    const paths = stringsIn(asked.fileSystem).filter((s) => path.isAbsolute(s));
    return {
      itemId: text(params.itemId),
      tool: 'RequestPermissions',
      args: asked,
      risk: asked.network ? 'network' : 'write',
      description: 'Codex wants more permissions for this turn',
      reason: params.reason,
      verdict: paths.some((p) => this.evaluate('Edit', { file_path: p }) === 'deny') ? 'deny' : 'none',
    };
  }

  /** Codex asks about MCP tool calls through an elicitation with these `_meta` fields. */
  private mcpQuestion(params: CodexParams): Question | null {
    const meta = record(params._meta);
    if (meta.codex_approval_kind !== 'mcp_tool_call') return null;
    const server = text(params.serverName) || 'server';
    const tool = `mcp__${server}__${text(meta.tool_name) || 'tool'}`;
    return {
      itemId: '',
      tool,
      args: record(meta.tool_params),
      risk: 'write',
      description: `Codex wants to use ${tool}`,
      reason: params.message,
      verdict: 'none', // permission rules only cover commands and paths
      // Codex marks calls that a person should confirm even when the server is approved
      mcpTool: !meta.codex_sensitive_action && !meta.codex_requires_user_input,
    };
  }

  private async decide(question: Question | null, request: CodexServerRequest): Promise<Answer> {
    const { options } = this;
    if (options.signal?.aborted) return 'cancel';
    if (!question || question.verdict === 'deny' || options.readOnly) return 'decline';
    if (question.verdict === 'allow' || this.mode === 'auto-all') return 'accept';
    if (this.mode === 'auto-edit' && (question.workspaceEdit || question.mcpTool)) return 'accept';
    if (!options.requestApproval) return 'decline';
    return this.showCard(question, request, options.requestApproval);
  }

  private async showCard(
    question: Question,
    request: CodexServerRequest,
    requestApproval: NonNullable<CodexApprovalsOptions['requestApproval']>
  ): Promise<Answer> {
    const { sessionId, turnId, signal, onEvent, onApprovalModeChange } = this.options;
    const approvalId = `codexreq_${crypto.randomUUID().slice(0, 10)}`;
    const card: ApprovalRequest = {
      approvalId,
      sessionId,
      turnId,
      toolCall: {
        id: question.itemId ? `codex_${turnId}_${question.itemId}` : approvalId,
        name: question.tool,
        arguments: question.args,
      },
      riskLevel: question.risk,
      description: question.description,
      reason: text(question.reason) || undefined,
      blockedPath: question.blockedPath,
      canAlwaysAllow: Boolean(question.suggestedRule),
      suggestedRule: question.suggestedRule,
    };
    onEvent({ type: 'tool_approval_required', sessionId, turnId, request: card });

    const withdrawn = new Promise<null>((resolve) => {
      if (request.signal.aborted) resolve(null);
      request.signal.addEventListener('abort', () => resolve(null), { once: true });
      signal?.addEventListener('abort', () => resolve(null), { once: true });
    });
    const decision = await Promise.race([requestApproval(card).catch(() => null), withdrawn]);
    onEvent({
      type: 'tool_approval_resolved',
      sessionId,
      turnId,
      approvalId,
      decision: decision ?? { approved: false, feedback: 'The request was cancelled.' },
    });
    if (!decision || signal?.aborted) return 'cancel';
    if (!decision.approved) return 'decline';
    if (decision.upgradeMode) {
      this.mode = decision.upgradeMode;
      onApprovalModeChange?.(decision.upgradeMode);
    }
    return 'accept';
  }
}
