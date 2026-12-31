import { type ChildProcess } from 'node:child_process';
import { sanitizeChildEnv } from '../process/env-hygiene.js';
import { spawnIsolatedProcess, type IsolatedProcess } from '../process/process-isolation.js';
import { cleanupSandboxCommand, wrapCommandForSandbox } from '../process/sandbox.js';
import type { EnvHygieneOptions, SandboxConfig } from '../types/index.js';
import type { CliProcessResult } from './cli-process.js';

/**
 * Client for `codex app-server` over stdio: one JSON message per line, JSON-RPC 2.0 without the
 * `jsonrpc` field. Both sides send requests, and every request from the server is answered here,
 * with a refusal when nobody handles it. Checked against openai/codex `rust-v0.180.0`
 * (`codex-rs/app-server-protocol`); only its stable API is used (`experimentalApi: false`).
 */

/** Output kept for error reports. */
const KEEP_CHARS = 64_000;
/** A background process can hold the output pipes open after the server itself exited. */
const PIPE_GRACE_MS = 2000;
/** Closing stdin asks the server to stop; then it gets SIGTERM, then SIGKILL. */
const EOF_GRACE_MS = 3000;
const TERM_GRACE_MS = 2000;

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export type CodexRequestId = string | number;
export type CodexParams = Record<string, unknown>;

export interface CodexServerRequest {
  id: CodexRequestId;
  method: string;
  params: CodexParams;
  /** Fires when an answer is no longer wanted: Codex withdrew the request, or the server is gone. */
  signal: AbortSignal;
}

export interface CodexAppServerClientOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onNotification: (method: string, params: CodexParams) => void;
  /** The `result` to answer with; undefined (or a rejection) refuses the request. */
  onServerRequest: (request: CodexServerRequest) => Promise<unknown>;
  /** Optional child-process env secret stripping config. */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config (fails closed if mode !== 'off' and unavailable). */
  sandbox?: SandboxConfig;
}

/** The server answered a request with an error. */
export class CodexRpcError extends Error {
  constructor(
    message: string,
    readonly code: number
  ) {
    super(message);
    this.name = 'CodexRpcError';
  }
}

/** The server went away, or didn't answer in time. */
export class CodexConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexConnectionError';
  }
}

interface PendingRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

function asParams(value: unknown): CodexParams {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as CodexParams) : {};
}

export class CodexAppServerClient {
  /** Settles once the process ended and its output was read. */
  readonly closed: Promise<CliProcessResult>;
  private readonly result: CliProcessResult = {
    exitCode: null,
    exitSignal: null,
    aborted: false,
    stderr: '',
    plainOutput: '',
    malformedLines: 0,
    handlerError: null,
  };
  private readonly pending = new Map<CodexRequestId, PendingRequest>();
  private readonly incoming = new Map<CodexRequestId, AbortController>();
  private nextId = 1;
  private exited = false;
  private closing: Promise<CliProcessResult> | null = null;

  private constructor(
    private readonly isolated: IsolatedProcess,
    private readonly options: CodexAppServerClientOptions
  ) {
    const { child } = isolated;
    this.child = child;
    this.closed = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.exited = true;
        this.dropRequests();
        void Promise.race([
          this.isolated.cleanupSurvivors({ graceMs: 500 }),
          new Promise<void>((r) => setTimeout(r, 2000).unref()),
        ]).then(() => resolve(this.result));
      };
      child.on('exit', (code, signal) => {
        this.result.exitCode = code;
        this.result.exitSignal = signal;
        setTimeout(finish, PIPE_GRACE_MS).unref();
      });
      child.on('close', finish);
    });
    this.readOutput();
  }

  private readonly child: ChildProcess;

  /** Starts the server. Rejects only when the process can't be started. */
  static async start(options: CodexAppServerClientOptions): Promise<CodexAppServerClient> {
    const sanitizedEnv =
      options.envHygiene && (options.envHygiene === true || options.envHygiene.enabled !== false)
        ? sanitizeChildEnv(options.env, typeof options.envHygiene === 'object' ? options.envHygiene : {})
        : options.env;

    let spawnBinary = options.binary;
    let spawnArgs = options.args;
    let spawnCwd = options.cwd;
    let spawnEnv = sanitizedEnv;
    let containerCleanup: (() => Promise<void>) | undefined;

    if (options.sandbox && options.sandbox.mode !== 'off') {
      const wrapped = wrapCommandForSandbox(options.binary, options.args, options.cwd, options.sandbox, {
        env: sanitizedEnv,
      });
      spawnBinary = wrapped.command;
      spawnArgs = wrapped.args;
      spawnCwd = wrapped.cwd;
      if (wrapped.envOverrides) {
        spawnEnv = { ...sanitizedEnv, ...wrapped.envOverrides };
      }
      if (wrapped.containerName) {
        containerCleanup = () => cleanupSandboxCommand(wrapped);
      }
    }

    const isolated = await spawnIsolatedProcess(spawnBinary, spawnArgs, {
      cwd: spawnCwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      label: 'AgenticDeck Codex server',
      scopePrefix: 'codex',
      onTerminate: containerCleanup,
    });
    const { child } = isolated;
    return new Promise((resolve, reject) => {
      const client = new CodexAppServerClient(isolated, options);
      child.once('spawn', () => resolve(client));
      // Later errors (a failed kill) are followed by `exit`
      child.on('error', reject);
    });
  }

  /** The handshake every connection starts with. */
  async initialize(timeoutMs: number): Promise<void> {
    await this.request(
      'initialize',
      {
        clientInfo: { name: 'agenticdeck', title: 'AgenticDeck', version: '1' },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
      timeoutMs
    );
    this.send({ method: 'initialized' });
  }

  /** Without `timeoutMs` it waits for as long as the server runs. */
  request(method: string, params: CodexParams, timeoutMs?: number): Promise<CodexParams> {
    return new Promise((resolve, reject) => {
      if (this.exited || this.closing) {
        reject(new CodexConnectionError(`Codex stopped before "${method}".`));
        return;
      }
      const id = this.nextId++;
      const entry: PendingRequest = { method, resolve: (result) => resolve(asParams(result)), reject };
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new CodexConnectionError(`Codex didn't answer "${method}" within ${Math.round(timeoutMs / 1000)} s.`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.send({ id, method, params });
    });
  }

  /** Stops the server and everything it started; resolves once it is gone. */
  close(): Promise<CliProcessResult> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<CliProcessResult> {
    const gone = (ms: number) =>
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        void this.closed.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    this.child.stdin?.end();
    if (!(await gone(EOF_GRACE_MS))) {
      this.kill('SIGTERM');
      if (!(await gone(TERM_GRACE_MS))) {
        this.kill('SIGKILL');
        // Should even that fail, the turn still has to end
        if (!(await gone(TERM_GRACE_MS))) {
          this.dropRequests();
          return this.result;
        }
      }
    }
    // Clean up any surviving descendants (including detached/sandboxed children in the scope)
    await this.isolated.cleanupSurvivors({ graceMs: 500 });
    return this.closed;
  }

  private kill(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.isolated.signalTreeSync(signal);
  }

  private send(message: Record<string, unknown>): void {
    const { stdin } = this.child;
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
  }

  private readOutput(): void {
    const { stdin, stdout, stderr } = this.child;
    stdin?.on('error', () => {
      // The process exited before reading its input; its exit code reports it
    });
    stderr?.setEncoding('utf8');
    stderr?.on('data', (chunk: string) => {
      this.result.stderr = (this.result.stderr + chunk).slice(-KEEP_CHARS);
    });
    // Lines can be megabytes long (images), so parts are only joined once a line is complete
    let parts: string[] = [];
    stdout?.setEncoding('utf8');
    stdout?.on('data', (chunk: string) => {
      const lines = chunk.split('\n');
      parts.push(lines[0]!);
      for (const next of lines.slice(1)) {
        this.onLine(parts.join(''));
        parts = [next];
      }
    });
    stdout?.on('end', () => this.onLine(parts.join('')));
  }

  private onLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    if (!line.startsWith('{')) {
      this.result.plainOutput = `${this.result.plainOutput}${line}\n`.slice(-KEEP_CHARS);
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.result.malformedLines++;
      return;
    }
    const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
    if (typeof message.method === 'string') {
      if (id === null) this.onNotification(message.method, asParams(message.params));
      else void this.onRequest(id, message.method, asParams(message.params));
    } else if (id !== null) {
      this.onResponse(id, message);
    }
  }

  private onResponse(id: CodexRequestId, message: Record<string, unknown>): void {
    const entry = this.pending.get(id);
    if (!entry) return; // answered after its timeout
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (message.error) {
      const error = asParams(message.error);
      entry.reject(
        new CodexRpcError(
          typeof error.message === 'string' && error.message ? error.message : `Codex refused "${entry.method}".`,
          typeof error.code === 'number' ? error.code : INTERNAL_ERROR
        )
      );
    } else {
      entry.resolve(message.result);
    }
  }

  private onNotification(method: string, params: CodexParams): void {
    if (method === 'serverRequest/resolved') this.incoming.get(params.requestId as CodexRequestId)?.abort();
    try {
      this.options.onNotification(method, params);
    } catch (err) {
      this.result.handlerError ??= err instanceof Error ? err : new Error(String(err));
    }
  }

  private async onRequest(id: CodexRequestId, method: string, params: CodexParams): Promise<void> {
    const controller = new AbortController();
    this.incoming.set(id, controller);
    let answer: Record<string, unknown>;
    try {
      const result = await this.options.onServerRequest({ id, method, params, signal: controller.signal });
      answer =
        result === undefined
          ? { error: { code: METHOD_NOT_FOUND, message: `AgenticDeck does not support "${method}".` } }
          : { result };
    } catch {
      answer = { error: { code: INTERNAL_ERROR, message: `AgenticDeck could not handle "${method}".` } };
    }
    this.incoming.delete(id);
    this.send({ id, ...answer });
  }

  /** The process is gone: nothing sent will be answered, and no answer is wanted. */
  private dropRequests(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new CodexConnectionError(`Codex stopped before answering "${entry.method}".`));
    }
    this.pending.clear();
    for (const controller of this.incoming.values()) controller.abort();
  }
}
