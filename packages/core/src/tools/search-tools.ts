import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { truncateToolOutput } from '../context/context-manager.js';
import type { AgentTool } from './types.js';
import { isPathInsideWorkspace, readWorkspaceFile, resolveWorkspacePath } from './types.js';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.vite', '.next']);

function globToRegex(pattern: string): RegExp {
  let escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  if (!escaped.startsWith('^')) escaped = `^${escaped}$`;
  return new RegExp(escaped);
}

export const grepTool: AgentTool = {
  name: 'grep',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'grep',
      description:
        'Search file contents across the workspace using ripgrep (fast regex or literal search).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search string or regex pattern.' },
          path: { type: 'string', description: 'Optional relative path or subdirectory to narrow search.' },
          fixed_strings: { type: 'boolean', description: 'Treat query as literal text rather than regex.' },
          glob: { type: 'string', description: 'Optional file filter glob (e.g. "*.ts").' },
        },
        required: ['query'],
      },
    },
  },
  describeAction: (args) => `Search "${String(args.query ?? '')}"`,
  async execute(args, ctx, toolCallId) {
    const query = String(args.query ?? '');
    if (!query) {
      return { toolCallId, name: this.name, isError: true, content: 'query is required.' };
    }
    const { realPath } = resolveWorkspacePath(ctx.workspacePath, String(args.path ?? '.'));
    const realRoot = resolveWorkspacePath(ctx.workspacePath, '.').realPath;

    const rgArgs = [
      '--no-config',
      '--no-follow',
      '--line-number',
      '--no-heading',
      '--color=never',
      '--max-count=50',
      '--glob=!.git/**',
      '--glob=!node_modules/**',
      '--glob=!dist/**',
    ];
    if (args.fixed_strings) rgArgs.push('-F');
    if (typeof args.glob === 'string' && args.glob.trim()) {
      rgArgs.push('--glob', args.glob.trim());
    }
    rgArgs.push('--', query, realPath);

    try {
      const { stdout } = await execFileAsync('rg', rgArgs, {
        cwd: realRoot,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      const normalized = stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 120)
        .map((line) => line.replace(realRoot + path.sep, '').replace(ctx.workspacePath + path.sep, ''))
        .join('\n');

      const out = await truncateToolOutput(normalized || 'No matches found.', 10_000, ctx.overflowDir, 'grep');
      return { toolCallId, name: this.name, content: out };
    } catch (err: unknown) {
      const e = err as { code?: number | string; stdout?: string; message?: string };
      // ripgrep exits with code 1 when zero matches found
      if (e.code === 1) {
        return { toolCallId, name: this.name, content: `No matches found for "${query}".` };
      }
      // Fallback pure-Node search if `rg` is not installed
      if (e.code === 'ENOENT') {
        const matches = await fallbackNodeGrep(realRoot, realPath, query, Boolean(args.fixed_strings));
        return {
          toolCallId,
          name: this.name,
          content: matches.length > 0 ? matches.join('\n') : `No matches found for "${query}".`,
        };
      }
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: `grep failed: ${e.message ?? String(err)}`,
      };
    }
  },
};

async function fallbackNodeGrep(
  workspaceRoot: string,
  searchRoot: string,
  query: string,
  fixedStrings: boolean
): Promise<string[]> {
  const results: string[] = [];
  const regex = fixedStrings ? null : new RegExp(query, 'i');

  async function walk(dir: string) {
    if (results.length >= 100) return;
    const stat = await fs.lstat(dir);
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      await scanFile(dir);
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= 100) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (!entry.isSymbolicLink()) {
        // Like ripgrep: links aren't followed, they may lead out of the folder
        await scanFile(full);
      }
    }
  }

  async function scanFile(filePath: string) {
    try {
      const { content: text } = await readWorkspaceFile(workspaceRoot, filePath, 'utf8');
      if (text.includes('\0')) return;
      const lines = text.split(/\r?\n/);
      const rel = path.relative(workspaceRoot, filePath);
      for (let i = 0; i < lines.length; i++) {
        const hit = regex ? regex.test(lines[i]) : lines[i].includes(query);
        if (hit) {
          results.push(`${rel}:${i + 1}:${lines[i]}`);
          if (results.length >= 100) break;
        }
      }
    } catch {
      // Skip unreadable files
    }
  }

  await walk(searchRoot);
  return results;
}

export const globTool: AgentTool = {
  name: 'glob',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files in the workspace matching a glob pattern (e.g. "src/**/*.ts", "**/*.json").',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern relative to workspace root.' },
          path: { type: 'string', description: 'Optional subdirectory to search within.' },
        },
        required: ['pattern'],
      },
    },
  },
  describeAction: (args) => `Find files matching "${String(args.pattern ?? '*')}"`,
  async execute(args, ctx, toolCallId) {
    const pattern = String(args.pattern ?? '**/*');
    const { realPath } = resolveWorkspacePath(ctx.workspacePath, String(args.path ?? '.'));
    const realRoot = resolveWorkspacePath(ctx.workspacePath, '.').realPath;
    const regex = globToRegex(pattern.replace(/\\/g, '/'));
    const matches: string[] = [];

    async function walk(dir: string) {
      if (matches.length >= 200) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= 200) break;
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink() && !isPathInsideWorkspace(realRoot, full)) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          const rel = path.relative(realPath, full).replace(/\\/g, '/');
          if (regex.test(rel)) {
            matches.push(path.relative(realRoot, full).replace(/\\/g, '/'));
          }
        }
      }
    }

    await walk(realPath);
    matches.sort();

    return {
      toolCallId,
      name: this.name,
      content:
        matches.length > 0
          ? matches.join('\n')
          : `No files matched pattern "${pattern}".`,
    };
  },
};
