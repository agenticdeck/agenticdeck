import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ContextUsage,
  LLMContentPart,
  LLMMessage,
  PlanItem,
  StoredMessage,
} from '../types/index.js';
import { stripThinkingBlocks } from '../llm/think-parser.js';
import { formatProjectMemoryBlock } from './project-memory.js';
// Function-level use only, so this import cycle with system-prompts.ts is safe
import { loadProjectInstructions, type ProjectInstructionsOptions } from './system-prompts.js';

/**
 * Byte-identical static system prompt designed for KV-cache prefix reuse on
 * LM Studio / llama.cpp. Dynamic repository state, plan checklists, and file
 * lists are intentionally NEVER injected here; they are attached to user/tool
 * messages so the KV cache stays warm across every step in a turn.
 */
export const STATIC_SYSTEM_PROMPT = `You are AgenticDeck, an autonomous local-first software engineering agent running on the user's machine.

Core Operating Principles:
1. End-to-End Execution: When the user asks to build a feature, app, or game, complete the full implementation—architecture, logic, UI, procedural assets/SVGs/styles, and wiring—so it runs cleanly without placeholders or TODO stubs.
2. Plan -> Build -> Verify -> Fix:
   - For multi-file tasks, call update_plan early and keep it updated as steps finish.
   - Explore first using list_dir, glob, grep, and targeted line-range read_file calls.
   - Inspect local package.json and node_modules type definitions (.d.ts) instead of guessing library APIs.
   - Prefer edit_file (search-and-replace) over rewriting large files.
   - After editing code, run the project's build, typecheck, or tests with run_command and fix any errors before finishing.
3. Context Discipline:
   - Read only the line ranges you need.
   - Keep responses clear, concise, and grounded in observed tool outputs.
4. Safety & Git Hygiene:
   - Never fabricate command outputs or test results.
   - Before committing or opening a PR, review changes with git_status_diff.`;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

export function estimateMessagesTokens(messages: LLMMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += 6; // role & formatting overhead
    if (typeof m.content === 'string') {
      total += estimateTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'text') {
          total += estimateTokens(part.text);
        } else if (part.type === 'image_url') {
          total += 512; // approximate vision token budget per image
        }
      }
    }
    if (m.tool_calls) {
      total += estimateTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

/** Whether a prompt and the reply reserved for it fit a model's context (an estimate, so an overflow is still possible). */
export function fitsContext(promptTokens: number, replyTokens: number, contextTokens: number): boolean {
  return promptTokens + replyTokens <= contextTokens;
}

export async function truncateToolOutput(
  output: string,
  maxChars = 12_000,
  overflowDir?: string,
  label = 'output'
): Promise<string> {
  if (output.length <= maxChars) return output;

  const headSize = Math.floor(maxChars * 0.6);
  const tailSize = Math.floor(maxChars * 0.35);
  const omitted = output.length - headSize - tailSize;

  let overflowNote = '';
  if (overflowDir) {
    try {
      await fs.mkdir(overflowDir, { recursive: true });
      const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
      const filePath = path.join(overflowDir, `${safeLabel}_${Date.now()}.log`);
      await fs.writeFile(filePath, output, 'utf8');
      overflowNote = ` Full output saved to: ${filePath}`;
    } catch {
      // Ignore overflow file write error
    }
  }

  return (
    output.slice(0, headSize) +
    `\n\n... [${omitted} characters truncated.${overflowNote}] ...\n\n` +
    output.slice(output.length - tailSize)
  );
}

export const OBSERVATION_MASK_THRESHOLD = 0.58;
export const OBSERVATION_MASK_MIN_CHARS = 600;
export const OBSERVATION_MASK_KEEP_RECENT = 6;
export const COMPACT_THRESHOLD = 0.72;

const MASK_PREFIX = '[Observation masked: ';
const OVERFLOW_PATH_RE = /Full output saved to:\s*([^\]\r\n]+)/;
const READ_FILE_HEADER_RE = /^File:\s+([^\r\n(]+?)\s+\(\d+\s+lines\)/;

export interface ObservationMaskOptions {
  minChars?: number;
  keepRecent?: number;
  /** Tool messages belonging to this turn are left untouched unless `includeActiveTurn` is true. */
  activeTurnId?: string;
  /** Allow masking older tool messages in the active turn to avoid hard compaction / overflow. */
  includeActiveTurn?: boolean;
}

export interface ObservationMaskResult {
  messages: StoredMessage[];
  maskedCount: number;
  savedChars: number;
}

export function isMaskedObservation(content: string): boolean {
  return content.startsWith(MASK_PREFIX);
}

export function formatPlanChecklist(plan: PlanItem[]): string {
  return plan.map((p) => `- [${p.status}] (${p.id}) ${p.title}`).join('\n');
}

export function formatCurrentPlanBlock(plan: PlanItem[]): string {
  if (plan.length === 0) return '';
  return `[Current Plan]\n${formatPlanChecklist(plan)}`;
}

interface ToolCallHint {
  name: string;
  path?: string;
  command?: string;
}

function cleanSingleLine(value: string, maxLen = 80): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 3)}...` : flat;
}

function formatMaskedPlaceholder(msg: StoredMessage, hint?: ToolCallHint): string {
  const toolName = msg.toolName ?? hint?.name ?? 'tool';
  const targetPath =
    msg.filePath ??
    hint?.path ??
    (toolName === 'read_file' ? READ_FILE_HEADER_RE.exec(msg.content)?.[1]?.trim() : undefined);
  const targetCmd = hint?.command ? cleanSingleLine(hint.command) : undefined;

  let targetPart = '';
  if (targetPath) {
    targetPart = ` on ${targetPath}`;
  } else if (targetCmd) {
    targetPart = ` \`${targetCmd}\``;
  }

  const lineCount = msg.content.split(/\r?\n/).length;
  const charCount = msg.content.length;
  const overflowMatch = OVERFLOW_PATH_RE.exec(msg.content);
  const overflowPath = overflowMatch?.[1]?.trim();
  const overflowPart = overflowPath ? `; full output: ${overflowPath}` : '';

  const action =
    toolName === 'read_file'
      ? 're-read if needed'
      : toolName === 'run_command' || toolName === 'manage_process'
        ? 're-run if needed'
        : 're-read/re-run if needed';

  return `${MASK_PREFIX}${toolName}${targetPart} (${lineCount} lines, ${charCount} chars${overflowPart}) — ${action}]`;
}

/**
 * Deterministically replaces bulky old tool outputs with compact placeholders so the
 * conversation preamble and message structure stay intact (preserving KV-cache prefix
 * reuse longer before falling back to `compactHistory`).
 *
 * Preserves:
 * - the most recent `keepRecent` tool messages
 * - error tool results
 * - the latest `update_plan` result
 * - messages belonging to `activeTurnId` unless `includeActiveTurn` is true
 * - tool results already <= `minChars` or already masked
 */
export function maskOldObservations(
  history: StoredMessage[],
  options: ObservationMaskOptions = {}
): ObservationMaskResult {
  const minChars = options.minChars ?? OBSERVATION_MASK_MIN_CHARS;
  const keepRecent = options.keepRecent ?? OBSERVATION_MASK_KEEP_RECENT;
  const { activeTurnId, includeActiveTurn = false } = options;

  const toolIndices: number[] = [];
  let lastPlanIdx = -1;
  const callHints = new Map<string, ToolCallHint>();

  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role === 'assistant' && m.toolCalls) {
      for (const tc of m.toolCalls) {
        const args = tc.arguments ?? {};
        const p = args.path ?? args.file_path ?? args.notebook_path;
        const cmd = args.command;
        callHints.set(tc.id, {
          name: tc.name,
          path: typeof p === 'string' && p.trim() ? p.trim() : undefined,
          command: typeof cmd === 'string' && cmd.trim() ? cmd.trim() : undefined,
        });
      }
    } else if (m.role === 'tool') {
      toolIndices.push(i);
      if (m.toolName === 'update_plan') lastPlanIdx = i;
    }
  }

  const cutoff = Math.max(0, toolIndices.length - keepRecent);
  if (cutoff === 0) {
    return { messages: history, maskedCount: 0, savedChars: 0 };
  }

  const eligible = new Set(toolIndices.slice(0, cutoff));
  let messages: StoredMessage[] | null = null;
  let maskedCount = 0;
  let savedChars = 0;

  for (const idx of eligible) {
    if (idx === lastPlanIdx) continue;
    const msg = history[idx];
    if (msg.isError) continue;
    if (msg.content.length <= minChars) continue;
    if (isMaskedObservation(msg.content)) continue;
    if (activeTurnId !== undefined && msg.turnId === activeTurnId && !includeActiveTurn) continue;

    const hint = msg.toolCallId ? callHints.get(msg.toolCallId) : undefined;
    const placeholder = formatMaskedPlaceholder(msg, hint);
    if (placeholder.length >= msg.content.length) continue;

    if (!messages) messages = [...history];
    messages[idx] = { ...msg, content: placeholder };
    maskedCount++;
    savedChars += msg.content.length - placeholder.length;
  }

  return {
    messages: messages ?? history,
    maskedCount,
    savedChars,
  };
}

function formatUserAttachmentNotes(msg: StoredMessage): string {
  const fileAtts = (msg.attachments ?? []).filter((a) => a.kind === 'file');
  if (fileAtts.length === 0) return '';

  const blocks: string[] = [];
  for (const att of fileAtts) {
    const location = att.savedPath ? ` (saved at: ${att.savedPath})` : '';
    if (att.textContent) {
      blocks.push(`[Attached file: ${att.name}${location}]\n\`\`\`\n${att.textContent}\n\`\`\``);
    } else {
      blocks.push(`[Attached file: ${att.name} (${att.mimeType}, ${att.size} bytes)${location}]`);
    }
  }
  return blocks.join('\n\n');
}

export function storedMessagesToLLM(
  stored: StoredMessage[],
  options: {
    systemPrompt?: string;
    compactedSummary?: string | null;
    repoInstructions?: string | null;
    /** Cross-chat project memory (from `.localcode/memory.md`), sent after project instructions. */
    projectMemory?: string | null;
    /** Workspace outline (see `getRepoMap`), sent after the project instructions. */
    repoMap?: string | null;
    /** The `search_code` tool is available: say so in the preamble. */
    codeSearch?: boolean;
    /** Skill names and descriptions (see `formatSkillsPreamble`). */
    skills?: string | null;
    /** Deferred MCP tool catalog (see `formatMcpToolsCatalog`). */
    mcpToolsCatalog?: string | null;
    plan?: PlanItem[];
  } = {}
): LLMMessage[] {
  const messages: LLMMessage[] = [
    {
      role: 'system',
      content: options.systemPrompt ?? STATIC_SYSTEM_PROMPT,
    },
  ];

  // Keep repo instructions & compacted summary in an early stable user/assistant
  // context frame rather than mutating the static system prompt.
  const preambleParts: string[] = [];
  if (options.repoInstructions) {
    preambleParts.push(`[Project Instructions]\n${options.repoInstructions}`);
  }
  const projectMemoryBlock = formatProjectMemoryBlock(options.projectMemory);
  if (projectMemoryBlock) {
    preambleParts.push(projectMemoryBlock);
  }
  if (options.repoMap) {
    preambleParts.push(`[Repo Map]\n${options.repoMap}`);
  }
  if (options.codeSearch) {
    preambleParts.push(
      '[Search by Meaning]\nThis folder is indexed: use `search_code` to find code by what it does when you don\'t know the exact name.'
    );
  }
  if (options.skills) {
    preambleParts.push(`[Skills]\n${options.skills}`);
  }
  if (options.mcpToolsCatalog) {
    preambleParts.push(`[MCP Tools]\n${options.mcpToolsCatalog}`);
  }
  if (options.compactedSummary) {
    preambleParts.push(`[Compacted Conversation Summary]\n${options.compactedSummary}`);
  }
  if (preambleParts.length > 0) {
    messages.push({
      role: 'user',
      content: preambleParts.join('\n\n'),
    });
    messages.push({
      role: 'assistant',
      content: 'Understood. I will follow the project instructions and continue from the summarized context.',
    });
  }

  for (const msg of stored) {
    if (msg.role === 'user') {
      const attNotes = formatUserAttachmentNotes(msg);
      const textBody = attNotes ? `${msg.content}\n\n${attNotes}`.trim() : msg.content;
      if (msg.images && msg.images.length > 0) {
        const parts: LLMContentPart[] = [{ type: 'text', text: textBody || 'Please inspect the attached image(s).' }];
        for (const img of msg.images) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          });
        }
        messages.push({ role: 'user', content: parts });
      } else {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'user' && typeof prev.content === 'string' && messages.length > 1) {
          // Keep user/assistant roles alternating (strict chat templates like Gemma reject repeats)
          prev.content = `${prev.content}\n\n${textBody}`;
        } else {
          messages.push({ role: 'user', content: textBody });
        }
      }
    } else if (msg.role === 'assistant') {
      // Strip historical <think> traces to preserve context budget on 32B models
      const cleaned = stripThinkingBlocks(msg.content);
      // Skip empty replies left by failed generations (older builds stored them)
      if (!cleaned && !(msg.toolCalls && msg.toolCalls.length > 0)) continue;
      const llmMsg: LLMMessage = {
        role: 'assistant',
        content: cleaned || (msg.toolCalls && msg.toolCalls.length > 0 ? null : ''),
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        llmMsg.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArguments ?? JSON.stringify(tc.arguments),
          },
        }));
      }
      messages.push(llmMsg);
    } else if (msg.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: msg.toolCallId ?? 'unknown',
        name: msg.toolName,
        content: msg.content,
      });
    }
  }

  // Append active plan as a tiny trailing reminder on step 1 (when the last message
  // is a user message). On steps 2..N of a tool turn, `update_plan` returns the
  // current checklist in its own tool result so earlier messages stay untouched.
  if (options.plan && options.plan.length > 0) {
    const lastIdx = messages.length - 1;
    if (lastIdx >= 0 && messages[lastIdx].role === 'user' && messages[lastIdx].content) {
      const planBlock = formatCurrentPlanBlock(options.plan);
      const currentContent = messages[lastIdx].content;
      if (typeof currentContent === 'string') {
        messages[lastIdx] = {
          ...messages[lastIdx],
          content: `${currentContent}\n\n${planBlock}`,
        };
      } else if (Array.isArray(currentContent)) {
        messages[lastIdx] = {
          ...messages[lastIdx],
          content: [...currentContent, { type: 'text', text: `\n\n${planBlock}` }],
        };
      }
    }
  }

  return messages;
}

export function computeContextUsage(
  messages: LLMMessage[],
  maxTokens: number,
  compactedCount: number,
  toolSchemasOverheadTokens = 900
): ContextUsage {
  const estimatedTokens = estimateMessagesTokens(messages) + toolSchemasOverheadTokens;
  const safeMax = Math.max(maxTokens, 2048);
  return {
    estimatedTokens,
    maxTokens: safeMax,
    ratio: Math.min(1, estimatedTokens / safeMax),
    compactedCount,
  };
}

/**
 * Deterministic fallback compactor used when context exceeds threshold and
 * summarizing older turns is needed without risking an overflow call.
 */
export function buildDeterministicSummary(
  droppedMessages: StoredMessage[],
  previousSummary?: string | null
): string {
  const lines: string[] = [];
  if (previousSummary) {
    lines.push(previousSummary.trim());
    lines.push('---');
  }

  for (const m of droppedMessages) {
    if (m.role === 'user') {
      lines.push(`User: ${m.content.slice(0, 240).replace(/\s+/g, ' ')}`);
    } else if (m.role === 'assistant') {
      const text = stripThinkingBlocks(m.content).slice(0, 240).replace(/\s+/g, ' ');
      const tools = m.toolCalls?.map((t) => t.name).join(', ');
      if (text) lines.push(`Assistant: ${text}`);
      if (tools) lines.push(`Assistant called tools: ${tools}`);
    } else if (m.role === 'tool' && m.filePath) {
      lines.push(`Tool ${m.toolName ?? 'tool'} touched ${m.filePath}${m.isError ? ' (error)' : ''}`);
    }
  }

  return lines.join('\n').slice(-4000);
}

/**
 * Folds all but the most recent `keep` messages into the summary, without splitting a
 * tool call from its results. Returns null when there is too little history to compact.
 * Used by the agent loop (automatic, at 72% context) and by `/compact` (on demand).
 */
export function compactHistory(
  history: StoredMessage[],
  previousSummary?: string | null,
  keep = 6
): { summary: string; dropped: StoredMessage[]; kept: StoredMessage[] } | null {
  let splitIdx = Math.max(2, history.length - keep);
  while (splitIdx < history.length - 1 && history[splitIdx].role === 'tool') {
    splitIdx++;
  }
  if (splitIdx < 2 || splitIdx >= history.length) return null;
  const dropped = history.slice(0, splitIdx);
  return {
    summary: buildDeterministicSummary(dropped, previousSummary),
    dropped,
    kept: history.slice(splitIdx),
  };
}

/**
 * Loads LOCAL_CODE.md, AGENTS.md, CLAUDE.md and .claude/CLAUDE.md from the workspace root.
 */
export async function loadRepoInstructions(
  workspacePath: string,
  options?: ProjectInstructionsOptions
): Promise<string | null> {
  return loadProjectInstructions(workspacePath, options);
}
