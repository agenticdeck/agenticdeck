import fs from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { AgentTool } from './types.js';
import { resolveWorkspacePath } from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.vite',
  'coverage',
  '__pycache__',
  '.venv',
]);

export const readFileTool: AgentTool = {
  name: 'read_file',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a text file from the workspace with 1-indexed line numbers. Use start_line and end_line for large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file in the workspace.' },
          start_line: { type: 'integer', description: 'Optional 1-indexed start line (inclusive).' },
          end_line: { type: 'integer', description: 'Optional 1-indexed end line (inclusive).' },
        },
        required: ['path'],
      },
    },
  },
  describeAction: (args) => `Read ${String(args.path ?? 'file')}`,
  async execute(args, ctx, toolCallId) {
    const filePathArg = String(args.path ?? '');
    const { absPath, relPath } = resolveWorkspacePath(ctx.workspacePath, filePathArg);
    const raw = await fs.readFile(absPath, 'utf8');
    const lines = raw.split(/\r?\n/);

    const start = Math.max(1, Number(args.start_line ?? 1) || 1);
    const maxSpan = 400;
    const requestedEnd = args.end_line ? Number(args.end_line) : Math.min(lines.length, start + maxSpan - 1);
    const end = Math.min(lines.length, Math.max(start, requestedEnd));

    const numbered = lines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}: ${line}`)
      .join('\n');

    const truncatedNote =
      end < lines.length
        ? `\n\n[Showing lines ${start}-${end} of ${lines.length}. Pass start_line/end_line to read more.]`
        : '';

    return {
      toolCallId,
      name: this.name,
      filePath: relPath,
      content: `File: ${relPath} (${lines.length} lines)\n${numbered}${truncatedNote}`,
    };
  },
};

export const writeFileTool: AgentTool = {
  name: 'write_file',
  riskLevel: 'write',
  schema: {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Create a new file or completely overwrite an existing file. Creates parent directories automatically.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file to write.' },
          content: { type: 'string', description: 'Complete file contents.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  describeAction: (args) => `Write ${String(args.path ?? 'file')}`,
  async execute(args, ctx, toolCallId) {
    const filePathArg = String(args.path ?? '');
    const nextContent = String(args.content ?? '');
    const { absPath, relPath } = resolveWorkspacePath(ctx.workspacePath, filePathArg);

    let prevContent = '';
    let existed = true;
    try {
      prevContent = await fs.readFile(absPath, 'utf8');
    } catch {
      existed = false;
    }

    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, nextContent, 'utf8');

    const diff = createTwoFilesPatch(
      existed ? `a/${relPath}` : '/dev/null',
      `b/${relPath}`,
      prevContent,
      nextContent,
      '',
      '',
      { context: 3 }
    );

    const lineCount = nextContent.split(/\r?\n/).length;
    return {
      toolCallId,
      name: this.name,
      filePath: relPath,
      diff,
      content: `${existed ? 'Updated' : 'Created'} ${relPath} (${lineCount} lines).`,
    };
  },
};

function findFuzzyBlockRange(
  fileLines: string[],
  searchLines: string[]
): { startIdx: number; endIdx: number } | null {
  if (searchLines.length === 0) return null;
  const normalizedSearch = searchLines.map((l) => l.trim());
  const matches: Array<{ startIdx: number; endIdx: number }> = [];

  for (let i = 0; i <= fileLines.length - searchLines.length; i++) {
    let ok = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (fileLines[i + j].trim() !== normalizedSearch[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push({ startIdx: i, endIdx: i + searchLines.length });
    }
  }

  return matches.length === 1 ? matches[0] : null;
}

export const editFileTool: AgentTool = {
  name: 'edit_file',
  riskLevel: 'write',
  schema: {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Edit an existing file using search-and-replace. Include enough surrounding context in old_text so it matches uniquely.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file.' },
          old_text: { type: 'string', description: 'Exact text snippet to find in the file.' },
          new_text: { type: 'string', description: 'Replacement text.' },
          replace_all: {
            type: 'boolean',
            description: 'Optional. If true, replaces all occurrences of old_text.',
          },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  describeAction: (args) => `Edit ${String(args.path ?? 'file')}`,
  async execute(args, ctx, toolCallId) {
    const filePathArg = String(args.path ?? '');
    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');
    const replaceAll = Boolean(args.replace_all);

    if (!oldText) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: 'old_text cannot be empty. Use write_file to create or replace an entire file.',
      };
    }

    const { absPath, relPath } = resolveWorkspacePath(ctx.workspacePath, filePathArg);
    const original = await fs.readFile(absPath, 'utf8');

    let updated: string;
    const exactOccurrences = original.split(oldText).length - 1;

    if (exactOccurrences === 1) {
      updated = original.replace(oldText, newText);
    } else if (exactOccurrences > 1) {
      if (!replaceAll) {
        return {
          toolCallId,
          name: this.name,
          filePath: relPath,
          isError: true,
          content: `old_text matched ${exactOccurrences} times in ${relPath}. Include more surrounding lines so it matches uniquely, or pass replace_all: true.`,
        };
      }
      updated = original.split(oldText).join(newText);
    } else {
      // Whitespace-trimmed line-block fuzzy fallback (very helpful for 32B models)
      const eol = original.includes('\r\n') ? '\r\n' : '\n';
      const fileLines = original.split(/\r?\n/);
      const searchLines = oldText.split(/\r?\n/);
      const fuzzy = findFuzzyBlockRange(fileLines, searchLines);
      if (!fuzzy) {
        return {
          toolCallId,
          name: this.name,
          filePath: relPath,
          isError: true,
          content: `Could not find old_text in ${relPath}. Call read_file to inspect the current lines and retry with an exact snippet.`,
        };
      }
      const nextLines = [
        ...fileLines.slice(0, fuzzy.startIdx),
        ...newText.split(/\r?\n/),
        ...fileLines.slice(fuzzy.endIdx),
      ];
      updated = nextLines.join(eol);
    }

    await fs.writeFile(absPath, updated, 'utf8');

    const diff = createTwoFilesPatch(
      `a/${relPath}`,
      `b/${relPath}`,
      original,
      updated,
      '',
      '',
      { context: 3 }
    );

    return {
      toolCallId,
      name: this.name,
      filePath: relPath,
      diff,
      content: `Edited ${relPath} successfully.\n${diff}`,
    };
  },
};

export const listDirTool: AgentTool = {
  name: 'list_dir',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and directories inside a workspace path (skips .git and node_modules).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path (defaults to ".").' },
          max_depth: { type: 'integer', description: 'Max recursion depth (1-4, default 2).' },
        },
      },
    },
  },
  describeAction: (args) => `List directory ${String(args.path ?? '.')}`,
  async execute(args, ctx, toolCallId) {
    const dirArg = String(args.path ?? '.');
    const maxDepth = Math.min(4, Math.max(1, Number(args.max_depth ?? 2) || 2));
    const { absPath, relPath } = resolveWorkspacePath(ctx.workspacePath, dirArg);

    const lines: string[] = [];
    const maxEntries = 200;

    async function walk(currentAbs: string, depth: number, indent: string) {
      if (lines.length >= maxEntries) return;
      const entries = await fs.readdir(currentAbs, { withFileTypes: true });
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      for (const entry of entries) {
        if (lines.length >= maxEntries) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (entry.isDirectory()) {
          lines.push(`${indent}${entry.name}/`);
          if (depth < maxDepth) {
            await walk(path.join(currentAbs, entry.name), depth + 1, indent + '  ');
          }
        } else {
          lines.push(`${indent}${entry.name}`);
        }
      }
    }

    await walk(absPath, 1, '');

    const footer = lines.length >= maxEntries ? `\n[Truncated at ${maxEntries} entries]` : '';
    return {
      toolCallId,
      name: this.name,
      content:
        lines.length === 0
          ? `Directory ${relPath} is empty.`
          : `Directory ${relPath}:\n${lines.join('\n')}${footer}`,
    };
  },
};
