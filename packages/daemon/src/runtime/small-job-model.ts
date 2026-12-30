import { fitsContext, LMStudioClient } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { HELPER_CONTEXT, type NativeHelperService } from './native-helper-service.js';

export interface SmallJobRequest {
  /** Chosen by the caller for this request: always used, on the main server */
  modelId?: string | null;
  /** The main model to use when the helper can't do the job, such as the chat's own */
  mainModelId?: string | null;
  /** Estimated size of the whole prompt */
  promptTokens: number;
  /** Room to keep for the reply */
  replyTokens: number;
  signal?: AbortSignal;
}

export interface SmallJobModel {
  llm: LMStudioClient;
  modelId: string;
  maxContextTokens: number;
  isHelper: boolean;
  /** Call when the job ends, also when it failed; more than once does no harm. */
  release: () => void;
}

/** How the main model is reached, on any provider. */
export interface MainModel {
  createLLMClient(): Promise<LMStudioClient>;
  resolveModelAndContext(modelId?: string | null): Promise<{ modelId: string; maxContextTokens: number }>;
}

/** Picks the model for small jobs (commit messages, PR drafts, side questions, read-only subagents). */
export class SmallJobModels {
  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly helper: NativeHelperService,
    private readonly main: MainModel
  ) {}

  /** The helper model when it can take this job, otherwise the main model. */
  async resolve(request: SmallJobRequest): Promise<SmallJobModel> {
    return (await this.acquireHelper(request)) ?? this.resolveMain(request);
  }

  /** Runs a job; when the helper fails, runs it again on the main model. `beforeMain` may refuse by throwing. */
  async run<T>(
    request: SmallJobRequest,
    job: (model: SmallJobModel) => Promise<T>,
    beforeMain?: () => void
  ): Promise<T> {
    const helper = await this.acquireHelper(request);
    if (helper) {
      try {
        return await job(helper);
      } catch (err) {
        if (request.signal?.aborted) throw err;
        // For example a main-model load stopped it in mid-request
      } finally {
        helper.release();
      }
    }
    request.signal?.throwIfAborted();
    beforeMain?.();
    return job(await this.resolveMain(request));
  }

  /** The helper reserved for this job, or null when the main model must do it. */
  async acquireHelper(request: SmallJobRequest): Promise<SmallJobModel | null> {
    const settings = this.db.getSettings();
    if (request.modelId || settings.localProvider !== 'native' || !settings.nativeHelperEnabled) return null;
    const { promptTokens, replyTokens, signal } = request;
    // Checked first so a prompt that is too long doesn't load the helper for nothing
    if (signal?.aborted || !fitsContext(promptTokens, replyTokens, HELPER_CONTEXT)) return null;

    const lease = await untilAborted(this.helper.ensureLoaded(), signal, (late) => {
      if (late.available) late.release();
    });
    if (!lease?.available) return null;
    if (!fitsContext(promptTokens, replyTokens, lease.contextLength)) {
      lease.release();
      return null;
    }
    return {
      llm: new LMStudioClient({
        baseUrl: lease.baseUrl,
        apiKey: '',
        defaultContextLength: lease.contextLength,
        templateThinkingToggle: true,
      }),
      modelId: lease.modelId,
      maxContextTokens: lease.contextLength,
      isHelper: true,
      release: lease.release,
    };
  }

  private async resolveMain(request: SmallJobRequest): Promise<SmallJobModel> {
    // First: loading can change the server's address
    const model = await this.main.resolveModelAndContext(request.modelId || request.mainModelId);
    return { ...model, llm: await this.main.createLLMClient(), isHelper: false, release: () => {} };
  }
}

/** Null as soon as the signal aborts; a result that still arrives is given to `discard`. `work` must not reject. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, discard: (late: T) => void): Promise<T | null> {
  if (!signal) return work;
  return new Promise((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then((result) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) discard(result);
      resolve(signal.aborted ? null : result);
    });
  });
}
