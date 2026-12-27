import crypto from 'node:crypto';
import type {
  LLMMessage,
  LLMStreamResult,
  LLMTimings,
  LLMUsage,
  ModelInfo,
  OpenAIToolSchema,
  ToolCall,
} from '../types/index.js';
import { ThinkStreamParser } from './think-parser.js';
import { extractFallbackToolCalls, safeParseToolArguments } from './tool-parser.js';

export interface LMStudioClientOptions {
  baseUrl: string;
  apiKey?: string;
  defaultContextLength?: number;
  /**
   * llama.cpp server: also send `chat_template_kwargs.enable_thinking=false` when
   * thinking is off (its Jinja templates read that flag; LM Studio uses reasoning_effort).
   */
  templateThinkingToggle?: boolean;
  /** Fail a chat request that sends nothing for this long after it starts (default 15 min: big prompts on CPU are slow). */
  firstTokenTimeoutMs?: number;
  /** Fail a chat stream that goes silent for this long after its first data (default 5 min). */
  idleTimeoutMs?: number;
  /**
   * Generic OpenAI-compatible server (Ollama, OpenRouter, vLLM): skip LM Studio's `/api/v0`
   * probe and list models from `/v1/models` only.
   */
  openAICompatibleOnly?: boolean;
}

export interface StreamChatOptions {
  model: string;
  messages: LLMMessage[];
  tools?: OpenAIToolSchema[];
  temperature?: number;
  maxTokens?: number;
  /** Sent as `reasoning_effort`; 'none' disables thinking on reasoning models in LM Studio. */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
}

interface LMStudioNativeModel {
  id: string;
  type?: string;
  state?: 'loaded' | 'not-loaded';
  arch?: string;
  quantization?: string;
  loaded_context_length?: number;
  max_context_length?: number;
}

interface OpenAIModelItem {
  id: string;
  name?: string;
  /** OpenRouter */
  context_length?: number;
  /** vLLM */
  max_model_len?: number;
}

interface StreamingToolCallAcc {
  id: string;
  name: string;
  arguments: string;
}

export class LMStudioClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultContextLength: number;
  private readonly templateThinkingToggle: boolean;
  private readonly openAICompatibleOnly: boolean;
  private readonly firstTokenTimeoutMs: number;
  private readonly idleTimeoutMs: number;

  constructor(options: LMStudioClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.apiKey = options.apiKey ?? '';
    this.defaultContextLength = options.defaultContextLength ?? 32768;
    this.templateThinkingToggle = options.templateThinkingToggle ?? false;
    this.openAICompatibleOnly = options.openAICompatibleOnly ?? false;
    this.firstTokenTimeoutMs = options.firstTokenTimeoutMs ?? 15 * 60_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60_000;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      h['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return h;
  }

  /**
   * Discovers available models. Queries LM Studio's native `/api/v0/models` first
   * to obtain exact loaded state and context length, then falls back to `/v1/models`
   * for generic OpenAI-compatible servers.
   */
  async listModels(signal?: AbortSignal): Promise<{ connected: boolean; models: ModelInfo[]; error?: string }> {
    if (!this.openAICompatibleOnly) {
      try {
        const nativeRes = await fetch(`${this.baseUrl}/api/v0/models`, {
          headers: this.headers(),
          signal,
        });

        if (nativeRes.ok) {
          const body = (await nativeRes.json()) as { data?: LMStudioNativeModel[] } | LMStudioNativeModel[];
          const list = Array.isArray(body) ? body : (body.data ?? []);
          const models: ModelInfo[] = list
            .filter((m) => !m.type || m.type === 'llm' || m.type === 'vlm')
            .map((m) => ({
              id: m.id,
              name: m.id,
              provider: 'lmstudio',
              state: m.state,
              contextLength: m.loaded_context_length || m.max_context_length || this.defaultContextLength,
              maxContextLength: m.max_context_length,
              quantization: m.quantization,
              architecture: m.arch,
              ...(m.type ? { vision: m.type === 'vlm' } : {}),
            }));
          // Sort loaded models first
          models.sort((a, b) => (a.state === 'loaded' ? -1 : 1) - (b.state === 'loaded' ? -1 : 1));
          return { connected: true, models };
        }
      } catch {
        // Fallback to standard OpenAI /v1/models
      }
    }

    try {
      const v1Res = await fetch(`${this.baseUrl}/v1/models`, {
        headers: this.headers(),
        signal,
      });

      if (!v1Res.ok) {
        return {
          connected: false,
          models: [],
          error: `Server responded with HTTP ${v1Res.status}`,
        };
      }

      const body = (await v1Res.json()) as { data?: OpenAIModelItem[] };
      const models: ModelInfo[] = (body.data ?? []).map((m) => {
        const advertised = m.context_length || m.max_model_len;
        return {
          id: m.id,
          name: m.name || m.id,
          provider: 'openai-compatible',
          state: 'loaded',
          contextLength: advertised || this.defaultContextLength,
          ...(advertised ? { maxContextLength: advertised } : {}),
        };
      });
      return { connected: true, models };
    } catch (err) {
      return {
        connected: false,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async streamChat(options: StreamChatOptions): Promise<LLMStreamResult> {
    const payload: Record<string, unknown> = {
      model: options.model,
      messages: options.messages,
      stream: true,
      temperature: options.temperature ?? 0.2,
    };

    if (options.maxTokens) {
      payload.max_tokens = options.maxTokens;
    }
    if (options.reasoningEffort) {
      payload.reasoning_effort = options.reasoningEffort;
      if (this.templateThinkingToggle && options.reasoningEffort === 'none') {
        payload.chat_template_kwargs = { enable_thinking: false };
      }
    }
    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools;
      payload.tool_choice = 'auto';
    }

    // Watchdog: a server that never answers (or goes silent mid-stream) ends with a clear error, not a silent hang
    const watchdog = new AbortController();
    let timedOut: StreamTimeoutError | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number, first: boolean) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = new StreamTimeoutError(ms, first);
        watchdog.abort(timedOut);
      }, ms);
    };
    arm(this.firstTokenTimeoutMs, true);
    const signal = options.signal ? AbortSignal.any([options.signal, watchdog.signal]) : watchdog.signal;
    try {
      return await this.runStream(options, payload, signal, () => arm(this.idleTimeoutMs, false));
    } catch (err) {
      if (timedOut && !options.signal?.aborted) throw timedOut;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async runStream(
    options: StreamChatOptions,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    onData: () => void
  ): Promise<LLMStreamResult> {
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw toLlmError(errText || res.statusText, res.status);
    }

    if (!res.body) {
      throw new Error('LLM response did not contain a readable stream.');
    }

    const thinkParser = new ThinkStreamParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();

    let sseBuffer = '';
    let content = '';
    let thinking = '';
    let finishReason: string | undefined;
    let usage: LLMUsage | undefined;
    let timings: LLMTimings | undefined;
    let streamError: string | null = null;
    const toolCallMap = new Map<number, StreamingToolCallAcc>();

    const handleSseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }

      // LM Studio reports failures (e.g. context overflow) inside an HTTP 200 stream as `event: error`
      if (parsed.error) {
        const e = parsed.error as Record<string, unknown> | string;
        streamError =
          typeof e === 'string' ? e : String(e.message ?? parsed.message ?? JSON.stringify(e));
        return;
      }

      if (parsed.usage && typeof parsed.usage === 'object') {
        const u = parsed.usage as Record<string, unknown>;
        usage = {
          promptTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined,
          completionTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined,
          totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : undefined,
        };
      }

      timings = parseTimings(parsed.timings) ?? timings;

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (!first) return;

      if (typeof first.finish_reason === 'string') {
        finishReason = first.finish_reason;
      }

      const delta = first.delta as Record<string, unknown> | undefined;
      if (!delta) return;

      // Native reasoning field (DeepSeek / Qwen3 / LM Studio)
      const reasoningChunk =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';

      if (reasoningChunk) {
        thinking += reasoningChunk;
        options.onThinkingDelta?.(reasoningChunk);
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const split = thinkParser.push(delta.content);
        if (split.thinking) {
          thinking += split.thinking;
          options.onThinkingDelta?.(split.thinking);
        }
        if (split.text) {
          content += split.text;
          options.onTextDelta?.(split.text);
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tcRaw of delta.tool_calls) {
          const tc = tcRaw as Record<string, unknown>;
          const index = typeof tc.index === 'number' ? tc.index : 0;
          const existing = toolCallMap.get(index) ?? {
            id: typeof tc.id === 'string' ? tc.id : `call_${crypto.randomUUID().slice(0, 12)}`,
            name: '',
            arguments: '',
          };
          if (typeof tc.id === 'string' && tc.id) {
            existing.id = tc.id;
          }
          const fn = tc.function as Record<string, unknown> | undefined;
          if (fn) {
            if (typeof fn.name === 'string') existing.name += fn.name;
            if (typeof fn.arguments === 'string') existing.arguments += fn.arguments;
          }
          toolCallMap.set(index, existing);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        onData();
        sseBuffer += decoder.decode(value, { stream: true });
        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() ?? '';
        for (const line of lines) {
          handleSseLine(line);
        }
      }
      if (sseBuffer.trim()) {
        handleSseLine(sseBuffer);
      }
    } finally {
      reader.releaseLock();
    }

    if (streamError) {
      throw toLlmError(streamError);
    }

    const flushed = thinkParser.flush();
    if (flushed.thinking) {
      thinking += flushed.thinking;
      options.onThinkingDelta?.(flushed.thinking);
    }
    if (flushed.text) {
      content += flushed.text;
      options.onTextDelta?.(flushed.text);
    }

    // Assemble native tool calls
    let toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, acc]) => {
        const parsed = safeParseToolArguments(acc.arguments);
        return {
          id: acc.id,
          name: acc.name.trim(),
          arguments: parsed.arguments,
          rawArguments: acc.arguments,
          parseError: parsed.parseError,
        };
      })
      .filter((tc) => tc.name.length > 0);

    // Fallback: parse inline <tool_call> blocks if no native tool calls arrived
    if (toolCalls.length === 0 && content.includes('tool_call')) {
      const fallback = extractFallbackToolCalls(content);
      if (fallback.toolCalls.length > 0) {
        toolCalls = fallback.toolCalls;
        content = fallback.cleanedText;
      }
    }

    return {
      content: content.trim(),
      thinking: thinking.trim(),
      toolCalls,
      finishReason,
      usage,
      timings,
    };
  }
}

/** Reads llama-server's `timings`; anything missing or malformed is left out. */
function parseTimings(raw: unknown): LLMTimings | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const t = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: LLMTimings = {};
  // Time comes from `*_ms`, or is derived from the reported speed
  const speed = (n: unknown, ms: unknown, perSecond: unknown): [number, number] | null => {
    const tokens = num(n);
    if (!tokens) return null;
    const rate = num(perSecond);
    const time = num(ms) || (rate ? (tokens / rate) * 1000 : 0);
    return time > 0 ? [tokens, time] : null;
  };
  const prompt = speed(t.prompt_n, t.prompt_ms, t.prompt_per_second);
  if (prompt) [out.promptTokens, out.promptMs] = prompt;
  const predicted = speed(t.predicted_n, t.predicted_ms, t.predicted_per_second);
  if (predicted) [out.predictedTokens, out.predictedMs] = predicted;
  const drafted = num(t.draft_n);
  const accepted = num(t.draft_n_accepted);
  if (drafted && accepted !== undefined) {
    out.draftTokens = drafted;
    out.draftAcceptedTokens = accepted;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The model server sent nothing for too long (no first token, or a stream that went silent). */
export class StreamTimeoutError extends Error {
  constructor(ms: number, firstToken: boolean) {
    const mins = Math.round(ms / 60_000);
    const span = mins >= 1 ? `${mins} minute${mins === 1 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;
    super(
      firstToken
        ? `The local model sent no reply within ${span}. The model server may be stuck or overloaded: check it (Settings → Local models) and try again.`
        : `The local model stopped sending output for ${span}. The model server may be stuck: check it (Settings → Local models) and try again.`
    );
    this.name = 'StreamTimeoutError';
  }
}

/** Error thrown when the prompt does not fit in the model's loaded context window. */
export class ContextOverflowError extends Error {
  constructor(
    message: string,
    readonly promptTokens: number | null,
    readonly contextTokens: number | null
  ) {
    super(message);
    this.name = 'ContextOverflowError';
  }
}

/** Turns raw LM Studio / llama.cpp error payloads into an actionable Error. */
export function toLlmError(raw: string, status?: number): Error {
  const overflow =
    /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i.exec(raw) ??
    /n_prompt_tokens"?:\s*(\d+).*?n_ctx"?:\s*(\d+)/i.exec(raw);
  if (overflow || /exceed_context_size|context length|context size/i.test(raw)) {
    const prompt = overflow ? Number(overflow[1]) : null;
    const ctx = overflow ? Number(overflow[2]) : null;
    const sizes =
      prompt && ctx
        ? `This request needs ${prompt.toLocaleString('en-US')} tokens but the model is loaded with only ${ctx.toLocaleString('en-US')}. `
        : 'This request is larger than the model\'s loaded context window. ';
    return new ContextOverflowError(
      `${sizes}In LM Studio, reload the model with a larger "Context Length", shorten this chat's system prompt / project instructions, or start a new chat.`,
      prompt,
      ctx
    );
  }
  let detail = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    detail =
      (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ?? parsed.message ?? raw;
  } catch {
    // Not JSON
  }
  return new Error(`LM Studio request failed${status ? ` (${status})` : ''}: ${detail}`);
}
