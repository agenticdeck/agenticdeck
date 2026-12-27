import fs from 'node:fs/promises';
import path from 'node:path';
import { LspClient, type LspTimings, type LspTransport } from './client.js';
import type { FileDiagnostics } from './format.js';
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

interface Instance {
  client: LspClient;
  ready: Promise<void>;
  idle?: NodeJS.Timeout;
  busy: number;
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
    };
  }

  detect(workspacePath?: string): Promise<LanguageServerStatus[]> {
    return detectLanguageServers(workspacePath, this.servers);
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
    const relPath = path.relative(workspacePath, absPath).split(path.sep).join('/');
    const server = serverForFile(absPath, this.servers);
    if (!server) return { status: 'no_server', message: `No language server handles ${relPath}.` };
    const key = this.key(workspacePath, server);

    let text: string;
    try {
      const stat = await fs.stat(absPath);
      if (stat.size > MAX_FILE_BYTES) return { status: 'failed', message: `${relPath} is too large to check.` };
      text = await fs.readFile(absPath, 'utf8');
    } catch {
      this.instances.get(key)?.client.closeDocument(absPath);
      return { status: 'failed', message: `${relPath} could not be read.` };
    }

    const failure = this.failures.get(key);
    if (failure && Date.now() - failure.at < START_RETRY_MS) return { status: 'failed', message: failure.message };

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
          status: 'no_server',
          message: `No ${server.label} language server found. Install: ${server.installHint}`,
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

    clearTimeout(instance.idle);
    instance.busy += 1;
    try {
      await instance.ready;
      const diagnostics = await instance.client.diagnose(
        absPath,
        text,
        server.languages[path.extname(absPath).toLowerCase()]!,
        signal
      );
      if (!diagnostics) {
        return { status: 'failed', message: `The ${server.label} language server did not report in time.` };
      }
      this.failures.delete(key);
      return { status: 'ok', file: { path: relPath, diagnostics } };
    } catch (err) {
      const message = `The ${server.label} language server failed: ${err instanceof Error ? err.message : String(err)}`;
      this.failures.set(key, { at: Date.now(), message });
      this.stopInstance(key);
      return { status: 'failed', message };
    } finally {
      instance.busy -= 1;
      if (instance.busy === 0 && this.instances.get(key) === instance) {
        instance.idle = setTimeout(() => this.stopInstance(key), this.idleMs);
        instance.idle.unref();
      }
    }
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
