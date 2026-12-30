import crypto from 'node:crypto';
import type { AgentEvent, MessageImage, PlanItem, StoredMessage, ToolCall } from '../types/index.js';

/**
 * What both Codex runners (`codex exec --json` and `codex app-server`) share: turning Codex
 * items into tool calls and plans, and reporting a turn's messages. Items use the `codex exec`
 * field names; the app-server runner converts its own to them first.
 */

/** Drops the shell wrapper Codex puts around commands (`powershell.exe -Command '…'`, `bash -lc '…'`). */
export function unwrapShellCommand(command: string): string {
  const m = /^"?[^"']*?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|(?:ba|z)?sh)"?\s+(?:-NoProfile\s+)?(?:-Command|-l?c)\s+([\s\S]+)$/i.exec(
    command
  );
  const inner = (m?.[1] ?? command).trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(inner);
  return quoted ? quoted[2]! : inner;
}

export interface CodexItem {
  id?: string;
  type?: string;
  status?: string;
  text?: string;
  message?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  changes?: Array<{ path?: string; kind?: string }>;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: { message?: string } | null;
  query?: string;
  items?: Array<{ text?: string; completed?: boolean }>;
}

export interface CodexToolUse {
  call: ToolCall;
  output: string;
  isError: boolean;
  filePath?: string;
  /** Images an MCP tool returned (e.g. a browser screenshot). */
  images?: MessageImage[];
}

/** Image blocks of an MCP result (`mimeType`, or `mime_type` as some serializers write it). */
export function mcpResultImages(result: unknown): MessageImage[] {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  const images: MessageImage[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    if (o.type !== 'image' || typeof o.data !== 'string') continue;
    const mime = typeof o.mimeType === 'string' ? o.mimeType : typeof o.mime_type === 'string' ? o.mime_type : 'image/png';
    images.push({ mimeType: mime, data: o.data });
  }
  return images;
}

function mcpResultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  if (Array.isArray(content)) {
    const text = content
      .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n');
    if (text) return text;
    if (mcpResultImages(result).length) return '(image)';
  }
  return result == null ? '(completed)' : JSON.stringify(result, null, 2);
}

/** The tool calls a `codex exec --json` item stands for (a `file_change` can cover several files). */
export function codexToolUses(item: CodexItem, idPrefix: string): CodexToolUse[] {
  const id = `${idPrefix}_${item.id ?? crypto.randomUUID().slice(0, 6)}`;
  const failed = item.status === 'failed' || item.status === 'declined';
  switch (item.type) {
    case 'command_execution':
      return [
        {
          call: { id, name: 'Bash', arguments: { command: unwrapShellCommand(item.command ?? '') } },
          output: item.aggregated_output?.trim() || (failed ? '(command failed or was blocked by the sandbox)' : '(completed)'),
          isError: failed || Boolean(item.exit_code),
        },
      ];
    case 'file_change':
      return (item.changes ?? []).map((change, i) => ({
        call: {
          id: `${id}_${i}`,
          name: change.kind === 'add' ? 'Write' : 'Edit',
          arguments: { file_path: change.path ?? '', kind: change.kind ?? 'update' },
        },
        output: failed ? `Could not ${change.kind ?? 'update'} the file (blocked or rejected).` : `${change.kind ?? 'update'}: ${change.path ?? ''}`,
        isError: failed,
        filePath: change.path,
      }));
    case 'mcp_tool_call':
      return [
        {
          call: {
            id,
            name: `mcp__${item.server ?? 'server'}__${item.tool ?? 'tool'}`,
            arguments: item.arguments && typeof item.arguments === 'object' ? (item.arguments as Record<string, unknown>) : {},
          },
          output: item.error?.message ?? mcpResultText(item.result),
          isError: failed || Boolean(item.error),
          images: mcpResultImages(item.result),
        },
      ];
    case 'web_search':
      return [{ call: { id, name: 'WebSearch', arguments: { query: item.query ?? '' } }, output: '(searched)', isError: false }];
    default:
      return [];
  }
}

export function planFromCodexTodoList(item: CodexItem): PlanItem[] | null {
  const items = item.items;
  if (item.type !== 'todo_list' || !Array.isArray(items) || items.length === 0) return null;
  const current = items.findIndex((t) => !t.completed);
  return items.map((t, i) => ({
    id: `codex_${i + 1}`,
    title: t.text ?? '',
    status: t.completed ? 'completed' : i === current ? 'in_progress' : 'pending',
  }));
}

/** Reports one turn's replies, reasoning, tool calls and plan, and remembers how it was going. */
export class CodexTurnEmitter {
  /** At least one complete reply. */
  replied = false;
  /** The last complete step was a reply, not a tool call. */
  lastWasReply = false;
  private thinking = '';
  private streamedChars = 0;
  private readonly started = new Set<string>();

  constructor(
    private readonly turn: {
      sessionId: string;
      turnId: string;
      onEvent: (event: AgentEvent) => void;
      onMessagePersist: (message: StoredMessage) => void;
      onPlanPersist?: (plan: PlanItem[]) => void;
    }
  ) {}

  private get ids() {
    return { sessionId: this.turn.sessionId, turnId: this.turn.turnId };
  }

  /** Reply text as it arrives; `reply` saves the whole message later. */
  text(delta: string): void {
    this.streamedChars += delta.length;
    this.turn.onEvent({ type: 'text_delta', ...this.ids, delta });
    this.turn.onEvent({
      type: 'stream_progress',
      ...this.ids,
      phase: 'responding',
      outputTokens: Math.ceil(this.streamedChars / 3.8),
    });
  }

  reasoning(delta: string): void {
    this.thinking += delta;
    this.turn.onEvent({ type: 'thinking_delta', ...this.ids, delta });
  }

  /** What goes before a new block of reasoning, so it doesn't run into the previous one. */
  reasoningBreak(): string {
    return this.thinking ? '\n\n' : '';
  }

  reply(content: string): void {
    const message: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      ...this.ids,
      role: 'assistant',
      content,
      thinking: this.thinking || undefined,
      createdAt: Date.now(),
    };
    this.thinking = '';
    this.replied = true;
    this.lastWasReply = true;
    this.turn.onMessagePersist(message);
    this.turn.onEvent({ type: 'assistant_message', ...this.ids, message });
  }

  plan(plan: PlanItem[]): void {
    this.turn.onPlanPersist?.(plan);
    this.turn.onEvent({ type: 'plan_updated', ...this.ids, plan });
  }

  startTool(use: CodexToolUse): void {
    if (this.started.has(use.call.id)) return;
    this.started.add(use.call.id);
    this.lastWasReply = false;
    this.turn.onEvent({ type: 'tool_call_start', ...this.ids, toolCall: use.call, riskLevel: 'write' });
  }

  finishTool(use: CodexToolUse): void {
    this.startTool(use);
    this.lastWasReply = false;
    const shared = {
      toolCallId: use.call.id,
      content: use.output,
      filePath: use.filePath,
      isError: use.isError,
      images: use.images?.length ? use.images : undefined,
    };
    const message: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      ...this.ids,
      role: 'tool',
      toolCalls: [use.call],
      toolName: use.call.name,
      createdAt: Date.now(),
      ...shared,
    };
    this.turn.onMessagePersist(message);
    this.turn.onEvent({ type: 'tool_result', ...this.ids, message, result: { name: use.call.name, ...shared } });
  }
}
