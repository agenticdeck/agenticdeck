import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAugmentedEnv } from '../config/env.js';
import { JsonRpcConnection } from './jsonrpc.js';
import {
  normalizeLocations,
  type LspDiagnostic,
  type LspLocation,
  type LspRawSymbol,
} from './format.js';

export interface LspTimings {
  initializeMs: number;
  /** Longest wait for `publishDiagnostics` after a file is sent. */
  waitMs: number;
  /** Quiet time after a report before it is taken as final (longer for an empty one). */
  settleMs: number;
  /** Tight timeout for symbol / definition / references queries. */
  requestMs?: number;
}

export type LspTransport = { command: string; args: string[] } | { tcpPort: number };

interface OpenDocument {
  path: string;
  version: number;
  text: string;
  diagnostics: LspDiagnostic[] | null;
  /** Bumped on every report for this document. */
  reports: number;
}

const DEFAULT_REQUEST_MS = 5000;

/** File URIs differ in escaping and drive-letter case between servers: compare paths instead. */
function uriKey(uri: string): string {
  try {
    const file = path.resolve(fileURLToPath(uri));
    return process.platform === 'win32' ? file.toLowerCase() : file;
  } catch {
    return uri;
  }
}

/** One running language server for one folder. */
export class LspClient {
  private connection: JsonRpcConnection | null = null;
  private child: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private stopped = false;
  private readonly documents = new Map<string, OpenDocument>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly workspacePath: string,
    private readonly transport: LspTransport,
    private readonly timings: LspTimings
  ) {}

  get alive(): boolean {
    return this.connection !== null && !this.connection.isClosed;
  }

  openPaths(): string[] {
    return Array.from(this.documents.values(), (d) => d.path);
  }

  async start(): Promise<void> {
    const connection = await this.connect();
    if (this.stopped) throw new Error('stopped while starting');
    this.connection = connection;
    const rootUri = pathToFileURL(this.workspacePath).href;
    const workspaceFolders = [{ uri: rootUri, name: path.basename(this.workspacePath) }];
    connection.onNotification = (method, params) => {
      if (method === 'textDocument/publishDiagnostics') this.onDiagnostics(params);
    };
    connection.onRequest = (method, params) => {
      if (method === 'workspace/configuration') {
        return ((params as { items?: unknown[] })?.items ?? []).map(() => null);
      }
      if (method === 'workspace/workspaceFolders') return workspaceFolders;
      if (method === 'client/registerCapability' || method === 'window/workDoneProgress/create') return null;
      return undefined;
    };
    await connection.request(
      'initialize',
      {
        processId: process.pid,
        rootUri,
        rootPath: this.workspacePath,
        workspaceFolders,
        capabilities: {
          textDocument: {
            synchronization: { didSave: true },
            publishDiagnostics: { versionSupport: true },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            definition: { linkSupport: true },
            references: {},
          },
          workspace: { configuration: true, workspaceFolders: true },
        },
      },
      this.timings.initializeMs
    );
    connection.notify('initialized', {});
  }

  /**
   * Sends the file's current text and waits for the server's report on it.
   * Null when the server didn't report in time.
   */
  async diagnose(
    absPath: string,
    text: string,
    languageId: string,
    signal?: AbortSignal
  ): Promise<LspDiagnostic[] | null> {
    const connection = this.connection;
    if (!connection || connection.isClosed) throw new Error('the server stopped');
    const uri = pathToFileURL(absPath).href;
    const key = uriKey(uri);
    const existing = this.documents.get(key);
    if (existing && existing.text === text && existing.diagnostics !== null) return existing.diagnostics;

    const before = existing?.reports ?? 0;
    const { doc } = this.syncDocument(absPath, text, languageId, true);
    await this.waitForReport(doc, before, signal);
    return doc.diagnostics;
  }

  /** Queries `textDocument/documentSymbol` for a file. */
  async documentSymbols(
    absPath: string,
    text: string,
    languageId: string,
    signal?: AbortSignal
  ): Promise<LspRawSymbol[]> {
    const { uri } = this.syncDocument(absPath, text, languageId, false);
    const raw = await this.requestWithAbort(
      'textDocument/documentSymbol',
      { textDocument: { uri } },
      signal
    );
    return Array.isArray(raw) ? (raw as LspRawSymbol[]) : [];
  }

  /** Queries `textDocument/definition` at 0-based `line` and `character`. */
  async definition(
    absPath: string,
    text: string,
    languageId: string,
    line: number,
    character: number,
    signal?: AbortSignal
  ): Promise<LspLocation[]> {
    const { uri } = this.syncDocument(absPath, text, languageId, false);
    const raw = await this.requestWithAbort(
      'textDocument/definition',
      { textDocument: { uri }, position: { line, character } },
      signal
    );
    return normalizeLocations(raw);
  }

  /** Queries `textDocument/references` at 0-based `line` and `character`. */
  async references(
    absPath: string,
    text: string,
    languageId: string,
    line: number,
    character: number,
    includeDeclaration = true,
    signal?: AbortSignal
  ): Promise<LspLocation[]> {
    const { uri } = this.syncDocument(absPath, text, languageId, false);
    const raw = await this.requestWithAbort(
      'textDocument/references',
      {
        textDocument: { uri },
        position: { line, character },
        context: { includeDeclaration },
      },
      signal
    );
    return normalizeLocations(raw);
  }

  closeDocument(absPath: string): void {
    const uri = pathToFileURL(absPath).href;
    if (this.documents.delete(uriKey(uri))) {
      this.connection?.notify('textDocument/didClose', { textDocument: { uri } });
    }
  }

  stop(): void {
    this.stopped = true;
    const connection = this.connection;
    this.connection = null;
    if (connection && !connection.isClosed) {
      // Best effort: the process is killed right after
      void connection.request('shutdown', null, 1000).catch(() => {});
      connection.notify('exit', null);
      connection.close();
    }
    this.socket?.destroy();
    this.socket = null;
    const child = this.child;
    this.child = null;
    if (child?.pid && child.exitCode === null) {
      try {
        if (process.platform === 'win32') {
          // The server may sit behind a .cmd shim: take the whole tree down
          execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // Already gone
      }
    }
  }

  private syncDocument(
    absPath: string,
    text: string,
    languageId: string,
    forceSave: boolean
  ): { uri: string; doc: OpenDocument } {
    const connection = this.connection;
    if (!connection || connection.isClosed) throw new Error('the server stopped');
    const uri = pathToFileURL(absPath).href;
    const key = uriKey(uri);
    let doc = this.documents.get(key);
    let changed = false;

    if (!doc) {
      doc = { path: absPath, version: 1, text, diagnostics: null, reports: 0 };
      this.documents.set(key, doc);
      connection.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } });
      changed = true;
    } else if (doc.text !== text) {
      doc.version += 1;
      doc.text = text;
      doc.diagnostics = null;
      connection.notify('textDocument/didChange', {
        textDocument: { uri, version: doc.version },
        contentChanges: [{ text }],
      });
      changed = true;
    }
    if (changed || forceSave) {
      // Some servers (rust-analyzer, Godot) only update on save
      connection.notify('textDocument/didSave', { textDocument: { uri }, text });
    }
    return { uri, doc };
  }

  private requestWithAbort(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const connection = this.connection;
    if (!connection || connection.isClosed) return Promise.reject(new Error('the server stopped'));
    if (signal?.aborted) return Promise.reject(new Error('request aborted'));

    const timeoutMs = this.timings.requestMs ?? DEFAULT_REQUEST_MS;
    const req = connection.request(method, params, timeoutMs);
    if (!signal) return req;

    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => reject(new Error('request aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      req.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  private connect(): Promise<JsonRpcConnection> {
    const transport = this.transport;
    return new Promise((resolve, reject) => {
      if ('tcpPort' in transport) {
        const socket = net.connect({ host: '127.0.0.1', port: transport.tcpPort });
        this.socket = socket;
        socket.once('error', reject);
        socket.once('connect', () => resolve(new JsonRpcConnection(socket, socket)));
        return;
      }
      const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(transport.command);
      // Without this, cmd.exe looks for `node` in the folder itself before PATH
      const env = { ...getAugmentedEnv(), NoDefaultCurrentDirectoryInExePath: '1' };
      const options = { cwd: this.workspacePath, env, windowsHide: true };
      const child = viaShell
        ? spawn([transport.command, ...transport.args].map((a) => `"${a}"`).join(' '), { ...options, shell: true })
        : spawn(transport.command, transport.args, options);
      this.child = child;
      child.stderr?.resume();
      child.once('error', reject);
      child.once('spawn', () => {
        const connection = new JsonRpcConnection(child.stdout!, child.stdin!);
        child.once('exit', () => connection.close());
        resolve(connection);
      });
    });
  }

  private onDiagnostics(params: unknown): void {
    const report = params as { uri?: string; version?: number; diagnostics?: LspDiagnostic[] };
    if (!report?.uri) return;
    const doc = this.documents.get(uriKey(report.uri));
    if (!doc) return;
    // A late report about older text
    if (typeof report.version === 'number' && report.version < doc.version) return;
    doc.diagnostics = report.diagnostics ?? [];
    doc.reports += 1;
    for (const listener of this.listeners) listener();
  }

  private waitForReport(doc: OpenDocument, before: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let settle: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(deadline);
        clearTimeout(settle);
        this.listeners.delete(check);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const check = () => {
        if (doc.reports === before) return;
        clearTimeout(settle);
        // TypeScript reports an empty syntax pass first and the type errors a bit later
        settle = setTimeout(done, doc.diagnostics?.length ? this.timings.settleMs : this.timings.settleMs * 3);
      };
      const deadline = setTimeout(done, this.timings.waitMs);
      this.listeners.add(check);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }
}
