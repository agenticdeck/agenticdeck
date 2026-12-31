import path from 'node:path';
import { openWorkspaceFileRead } from '../tools/types.js';
import { LspClient, type LspTimings, type LspTransport } from './client.js';
import type { FileDiagnostics, LspLocation, LspRawSymbol } from './format.js';
import {
  detectLanguageServers,
  findServerExecutable,
  isPortOpen,
  LANGUAGE_SERVERS,
  serverForFile,
  type LanguageServerDefinition,
  type LanguageServerStatus,
} from './servers.js';

export interface LspManagerOptions extends Partial<LspTimings> {
  servers?: LanguageServerDefinition[];
  /** Stop a server after this long without use. */
  idleMs?: number;
}

export type FileCheckResult =
  | { status: 'ok'; file: FileDiagnostics }
  /** No server for this file type, or it isn't installed / running. */
  | { status: 'no_server'; message: string }
  /** The server failed to start or didn't report in time. */
  | { status: 'failed'; message: string };

export type LspSymbolsResult =
  | { status: 'ok'; path: string; symbols: LspRawSymbol[] }
  | { status: 'no_server'; message: string }
  | { status: 'failed'; message: string };

export type LspLocationsResult =
  | { status: 'ok'; locations: LspLocation[] }
  | { status: 'no_server'; message: string }
  | { status: 'failed'; message: string };

interface Instance {
  client: LspClient;
  ready: Promise<void>;
  idle?: NodeJS.Timeout;
  busy: number;
}

interface AcquiredClient {
  key: string;
  relPath: string;
  text: string;
  languageId: string;
  server: LanguageServerDefinition;
  instance: Instance;
}

const START_RETRY_MS = 60_000;
/** Files bigger than this are generated or minified: not worth sending to a server. */
const MAX_FILE_BYTES = 1_000_000;

function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Starts one language server per language per folder on first use and stops it when idle. */
export class LspManager {
  private readonly servers: LanguageServerDefinition[];
  private readonly timings: LspTimings;
  private readonly idleMs: number;
  private readonly instances = new Map<string, Instance>();
  private readonly failures = new Map<string, { at: number; message: string }>();
  /** Folders where the model wrote inside `node_modules`: their binaries are no longer run. */
  private readonly untrustedBins = new Set<string>();

  constructor(options: LspManagerOptions = {}) {
    this.servers = options.servers ?? LANGUAGE_SERVERS;
    this.idleMs = options.idleMs ?? 5 * 60_000;
    this.timings = {
      initializeMs: options.initializeMs ?? 15_000,
      waitMs: options.waitMs ?? 3000,
      settleMs: options.settleMs ?? 400,
      requestMs: options.requestMs ?? 5000,
    };
  }

  detect(workspacePath?: string): Promise<LanguageServerStatus[]> {
    return detectLanguageServers(workspacePath, this.servers);
  }

  /** True when at least one language server is installed or listening for `workspacePath`. */
  async hasAvailableServer(workspacePath: string): Promise<boolean> {
    const skipWorkspaceBin = this.untrustedBins.has(folderKey(workspacePath));
    // Check command-based servers synchronously first so common setups avoid any TCP probe
    for (const server of this.servers) {
      if (server.command && findServerExecutable(server.command, workspacePath, { skipWorkspaceBin })) {
        return true;
      }
    }
    for (const server of this.servers) {
      if (server.tcpPort && (await isPortOpen(server.tcpPort))) {
        return true;
      }
    }
    return false;
  }

  /** Records a file the model is about to write. */
  noteWrite(workspacePath: string, filePath: string): void {
    if (/(^|[\\/])node_modules([\\/]|$)/i.test(filePath)) this.untrustedBins.add(folderKey(workspacePath));
  }

  /** Whether a language server can check this file right now. */
  async canCheck(workspacePath: string, filePath: string): Promise<boolean> {
    const server = serverForFile(filePath, this.servers);
    return server !== null && (await this.transportFor(workspacePath, server)) !== null;
  }

  openFiles(workspacePath: string): string[] {
    const prefix = `${folderKey(workspacePath)}\0`;
    const out: string[] = [];
    for (const [key, instance] of this.instances) {
      if (key.startsWith(prefix)) out.push(...instance.client.openPaths());
    }
    return out;
  }

  async checkFile(workspacePath: string, absPath: string, signal?: AbortSignal): Promise<FileCheckResult> {
    const acquired = await this.acquireClient(workspacePath, absPath);
    if (!acquired.ok) return acquired.result;
    const { key, relPath, text, languageId, server, instance } = acquired;

    return this.runWithInstance(key, server, instance, true, async () => {
      const diagnostics = await instance.client.diagnose(absPath, text, languageId, signal);
      if (!diagnostics) {
        return { status: 'failed' as const, message: `The ${server.label} language server did not report in time.` };
      }
      return { status: 'ok' as const, file: { path: relPath, diagnostics } };
    });
  }

  /** Queries `textDocument/documentSymbol` for a single file. */
  async documentSymbols(workspacePath: string, absPath: string, signal?: AbortSignal): Promise<LspSymbolsResult> {
    const acquired = await this.acquireClient(workspacePath, absPath);
    if (!acquired.ok) return acquired.result;
    const { key, relPath, text, languageId, server, instance } = acquired;

    return this.runWithInstance(key, server, instance, false, async () => {
      const symbols = await instance.client.documentSymbols(absPath, text, languageId, signal);
      return { status: 'ok' as const, path: relPath, symbols };
    });
  }

  /** Queries `textDocument/definition` at 0-based `line` and `character`. */
  async definition(
    workspacePath: string,
    absPath: string,
    line: number,
    character: number,
    signal?: AbortSignal
  ): Promise<LspLocationsResult> {
    const acquired = await this.acquireClient(workspacePath, absPath);
    if (!acquired.ok) return acquired.result;
    const { key, text, languageId, server, instance } = acquired;

    return this.runWithInstance(key, server, instance, false, async () => {
      const locations = await instance.client.definition(absPath, text, languageId, line, character, signal);
      return { status: 'ok' as const, locations };
    });
  }

  /** Queries `textDocument/references` at 0-based `line` and `character`. */
  async references(
    workspacePath: string,
    absPath: string,
    line: number,
    character: number,
    options?: { includeDeclaration?: boolean; signal?: AbortSignal }
  ): Promise<LspLocationsResult> {
    const acquired = await this.acquireClient(workspacePath, absPath);
    if (!acquired.ok) return acquired.result;
    const { key, text, languageId, server, instance } = acquired;

    return this.runWithInstance(key, server, instance, false, async () => {
      const locations = await instance.client.references(
        absPath,
        text,
        languageId,
        line,
        character,
        options?.includeDeclaration ?? true,
        options?.signal
      );
      return { status: 'ok' as const, locations };
    });
  }

  /** Stops a folder's servers (before the folder is removed). */
  stopWorkspace(workspacePath: string): void {
    const prefix = `${folderKey(workspacePath)}\0`;
    for (const key of Array.from(this.instances.keys())) {
      if (key.startsWith(prefix)) this.stopInstance(key);
    }
  }

  dispose(): void {
    for (const key of Array.from(this.instances.keys())) this.stopInstance(key);
  }

  get runningCount(): number {
    return this.instances.size;
  }

  private async acquireClient(
    workspacePath: string,
    absPath: string
  ): Promise<({ ok: true } & AcquiredClient) | { ok: false; result: { status: 'no_server' | 'failed'; message: string } }> {
    const relPath = path.relative(workspacePath, absPath).split(path.sep).join('/');
    const server = serverForFile(absPath, this.servers);
    if (!server) {
      return { ok: false, result: { status: 'no_server', message: `No language server handles ${relPath}.` } };
    }
    const key = this.key(workspacePath, server);

    let text: string;
    try {
      const opened = await openWorkspaceFileRead(workspacePath, absPath);
      try {
        if (opened.stat.size > MAX_FILE_BYTES) {
          return { ok: false, result: { status: 'failed', message: `${relPath} is too large to check.` } };
        }
        text = await opened.handle.readFile('utf8');
      } finally {
        await opened.handle.close();
      }
    } catch {
      this.instances.get(key)?.client.closeDocument(absPath);
      return { ok: false, result: { status: 'failed', message: `${relPath} could not be read.` } };
    }

    const failure = this.failures.get(key);
    if (failure && Date.now() - failure.at < START_RETRY_MS) {
      return { ok: false, result: { status: 'failed', message: failure.message } };
    }

    let instance = this.instances.get(key);
    // A server that exited or crashed is started again
    if (instance && !instance.client.alive && instance.busy === 0) {
      this.stopInstance(key);
      instance = undefined;
    }
    if (!instance) {
      const transport = await this.transportFor(workspacePath, server);
      if (!transport) {
        return {
          ok: false,
          result: {
            status: 'no_server',
            message: `No ${server.label} language server found. Install: ${server.installHint}`,
          },
        };
      }
      // Another call may have started it while we were looking
      instance = this.instances.get(key);
      if (!instance) {
        const client = new LspClient(path.resolve(workspacePath), transport, this.timings);
        instance = { client, ready: client.start(), busy: 0 };
        this.instances.set(key, instance);
      }
    }

    const languageId = server.languages[path.extname(absPath).toLowerCase()]!;
    return { ok: true, key, relPath, text, languageId, server, instance };
  }

  private async runWithInstance<T extends { status: string }>(
    key: string,
    server: LanguageServerDefinition,
    instance: Instance,
    stopOnRequestError: boolean,
    fn: () => Promise<T>
  ): Promise<T | { status: 'failed'; message: string }> {
    clearTimeout(instance.idle);
    instance.busy += 1;
    let started = false;
    try {
      await instance.ready;
      started = true;
      const result = await fn();
      this.failures.delete(key);
      return result;
    } catch (err) {
      const message = `The ${server.label} language server failed: ${err instanceof Error ? err.message : String(err)}`;
      if (!started || stopOnRequestError || !instance.client.alive) {
        this.failures.set(key, { at: Date.now(), message });
        this.stopInstance(key);
      }
      return { status: 'failed', message };
    } finally {
      instance.busy -= 1;
      if (instance.busy === 0 && this.instances.get(key) === instance) {
        instance.idle = setTimeout(() => this.stopInstance(key), this.idleMs);
        instance.idle.unref();
      }
    }
  }

  private key(workspacePath: string, server: LanguageServerDefinition): string {
    return `${folderKey(workspacePath)}\0${server.id}`;
  }

  private async transportFor(
    workspacePath: string,
    server: LanguageServerDefinition
  ): Promise<LspTransport | null> {
    if (server.tcpPort) {
      return (await isPortOpen(server.tcpPort)) ? { tcpPort: server.tcpPort } : null;
    }
    if (!server.command) return null;
    const command = findServerExecutable(server.command, workspacePath, {
      skipWorkspaceBin: this.untrustedBins.has(folderKey(workspacePath)),
    });
    return command ? { command, args: server.args ?? [] } : null;
  }

  private stopInstance(key: string): void {
    const instance = this.instances.get(key);
    if (!instance) return;
    this.instances.delete(key);
    clearTimeout(instance.idle);
    instance.client.stop();
  }
}
