import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getAugmentedEnv } from '../config/env.js';

export interface LanguageServerDefinition {
  id: string;
  label: string;
  /** File extension (lowercase, with dot) → LSP languageId. */
  languages: Record<string, string>;
  /** Executable name looked up in the folder's `node_modules/.bin` and on PATH. */
  command?: string;
  args?: string[];
  /** Server that is already running and listens on localhost (Godot's editor). */
  tcpPort?: number;
  installHint: string;
}

export const LANGUAGE_SERVERS: LanguageServerDefinition[] = [
  {
    id: 'typescript',
    label: 'TypeScript / JavaScript',
    languages: {
      '.ts': 'typescript',
      '.mts': 'typescript',
      '.cts': 'typescript',
      '.tsx': 'typescriptreact',
      '.js': 'javascript',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
      '.jsx': 'javascriptreact',
    },
    command: 'typescript-language-server',
    args: ['--stdio'],
    installHint: 'npm install -g typescript-language-server typescript',
  },
  {
    id: 'python',
    label: 'Python',
    languages: { '.py': 'python', '.pyi': 'python' },
    command: 'pyright-langserver',
    args: ['--stdio'],
    installHint: 'npm install -g pyright',
  },
  {
    id: 'go',
    label: 'Go',
    languages: { '.go': 'go' },
    command: 'gopls',
    installHint: 'go install golang.org/x/tools/gopls@latest',
  },
  {
    id: 'rust',
    label: 'Rust',
    languages: { '.rs': 'rust' },
    command: 'rust-analyzer',
    installHint: 'rustup component add rust-analyzer',
  },
  {
    id: 'csharp',
    label: 'C#',
    languages: { '.cs': 'csharp' },
    command: 'csharp-ls',
    installHint: 'dotnet tool install --global csharp-ls',
  },
  {
    id: 'gdscript',
    label: 'GDScript (Godot)',
    languages: { '.gd': 'gdscript' },
    tcpPort: 6005,
    installHint: 'Open the project in the Godot editor: its language server listens on port 6005.',
  },
];

export interface LanguageServerStatus {
  id: string;
  label: string;
  found: boolean;
  /** Executable path, or host:port for a running server. */
  location: string | null;
  installHint: string;
}

export function serverForFile(
  filePath: string,
  servers: LanguageServerDefinition[] = LANGUAGE_SERVERS
): LanguageServerDefinition | null {
  const ext = path.extname(filePath).toLowerCase();
  return servers.find((s) => Object.hasOwn(s.languages, ext)) ?? null;
}

function executableIn(dir: string, name: string): string | null {
  // On Windows npm also writes an extensionless shell script, which can't be spawned
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const candidate of names) {
    const full = path.join(dir, candidate);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Keep looking
    }
  }
  return null;
}

/** The folder's own `node_modules/.bin` first (unless excluded), then PATH. */
export function findServerExecutable(
  name: string,
  workspacePath?: string,
  options: { skipWorkspaceBin?: boolean; env?: NodeJS.ProcessEnv } = {}
): string | null {
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  if (workspacePath && !options.skipWorkspaceBin) {
    const local = executableIn(path.join(workspacePath, 'node_modules', '.bin'), name);
    if (local) return local;
  }
  const env = options.env ?? getAugmentedEnv();
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    // Relative PATH entries would resolve inside whatever folder is current
    if (!path.isAbsolute(dir)) continue;
    const found = executableIn(dir, name);
    if (found) return found;
  }
  return null;
}

export function isPortOpen(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** What Settings lists: every known server, whether it was found and how to get it. */
export async function detectLanguageServers(
  workspacePath?: string,
  servers: LanguageServerDefinition[] = LANGUAGE_SERVERS
): Promise<LanguageServerStatus[]> {
  const env = getAugmentedEnv();
  return Promise.all(
    servers.map(async (server) => {
      let location: string | null = null;
      if (server.tcpPort) {
        if (await isPortOpen(server.tcpPort)) location = `127.0.0.1:${server.tcpPort}`;
      } else if (server.command) {
        location = findServerExecutable(server.command, workspacePath, { env });
      }
      return {
        id: server.id,
        label: server.label,
        found: location !== null,
        location,
        installHint: server.installHint,
      };
    })
  );
}
