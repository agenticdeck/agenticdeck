import crypto from 'node:crypto';
import type { ToolCall } from '../types/index.js';

export interface ParsedFallbackResult {
  cleanedText: string;
  toolCalls: ToolCall[];
}

export function safeParseToolArguments(raw: string): {
  arguments: Record<string, unknown>;
  parseError?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { arguments: {} };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed as Record<string, unknown> };
    }
    return {
      arguments: {},
      parseError: `Tool arguments must be a JSON object, received ${Array.isArray(parsed) ? 'array' : typeof parsed}.`,
    };
  } catch (err) {
    // Attempt minor repair for trailing commas or single-line control chars
    try {
      const relaxed = trimmed.replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(relaxed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { arguments: parsed as Record<string, unknown> };
      }
    } catch {
      // fall through to structured parseError
    }
    return {
      arguments: {},
      parseError: `Malformed JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Fallback parser for local models that emit tool calls inline using
 * `<tool_call>{...}</tool_call>` (Qwen/Hermes style) or ```tool_call ... ``` fences
 * instead of native OpenAI tool_calls deltas.
 */
export function extractFallbackToolCalls(content: string): ParsedFallbackResult {
  const toolCalls: ToolCall[] = [];
  let cleaned = content;

  const patterns = [
    /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi,
    /```(?:tool_call|tool)\s*\n([\s\S]*?)```/gi,
  ];

  for (const regex of patterns) {
    cleaned = cleaned.replace(regex, (fullMatch, inner: string) => {
      const candidate = parseInlineToolPayload(inner);
      if (candidate) {
        toolCalls.push(candidate);
        return '';
      }
      return fullMatch;
    });
  }

  return {
    cleanedText: cleaned.trim(),
    toolCalls,
  };
}

function parseInlineToolPayload(raw: string): ToolCall | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const name =
      typeof obj.name === 'string'
        ? obj.name
        : typeof obj.tool === 'string'
          ? obj.tool
          : null;
    if (!name) return null;

    const rawArgs = obj.arguments ?? obj.parameters ?? obj.args ?? {};
    if (typeof rawArgs === 'string') {
      const parsed = safeParseToolArguments(rawArgs);
      return {
        id: `call_${crypto.randomUUID().slice(0, 12)}`,
        name,
        arguments: parsed.arguments,
        rawArguments: rawArgs,
        parseError: parsed.parseError,
      };
    }
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      return {
        id: `call_${crypto.randomUUID().slice(0, 12)}`,
        name,
        arguments: rawArgs as Record<string, unknown>,
        rawArguments: JSON.stringify(rawArgs),
      };
    }
    return {
      id: `call_${crypto.randomUUID().slice(0, 12)}`,
      name,
      arguments: {},
      rawArguments: trimmed,
      parseError: 'Inline tool call arguments must be a JSON object.',
    };
  } catch (err) {
    // Try to salvage name so the agent loop can send a targeted repair error
    const nameMatch = trimmed.match(/"name"\s*:\s*"([^"]+)"/);
    if (nameMatch) {
      return {
        id: `call_${crypto.randomUUID().slice(0, 12)}`,
        name: nameMatch[1],
        arguments: {},
        rawArguments: trimmed,
        parseError: `Malformed inline tool_call JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return null;
  }
}
