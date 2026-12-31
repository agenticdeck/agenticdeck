import fs from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { matchBaselinePathDeny } from '../permissions/baseline-safety.js';
import type { ToolExecutionResult } from '../types/index.js';
import type { AgentTool, ToolContext } from './types.js';
import {
  isPathInsideWorkspace,
  readWorkspaceFile,
  resolveWorkspacePath,
  writeWorkspaceFile,
} from './types.js';

function checkBaselineFilePath(
  filePathArg: string,
  ctx: ToolContext,
  toolCallId: string,
  toolName: string
): ToolExecutionResult | null {
  if (ctx.baselineSafety === false) return null;
  const denied = matchBaselinePathDeny(filePathArg, ctx.workspacePath);
  if (!denied) return null;
  return {
    toolCallId,
    name: toolName,
    isError: true,
    content: `Blocked by baseline safety rule (${denied.id}: deny path "${denied.pattern}") for "${filePathArg}".`,
  };
}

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

/**
 * Short deterministic 2-char lowercase hex hash derived from trimmed line content,
 * allowing line-anchored edits without re-quoting whitespace.
 */
export function computeLineHash(line: string): string {
  const trimmed = line.trim();
  let hash = 2166136261;
  for (let i = 0; i < trimmed.length; i++) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const byte = ((hash >>> 24) ^ (hash >>> 16) ^ (hash >>> 8) ^ hash) & 0xff;
  return byte.toString(16).padStart(2, '0');
}

export function parseLineAnchor(raw: string): { line: number; hash: string } | null {
  const cleaned = raw.trim().replace(/\|$/, '').trim();
  const match = /^(\d+):([0-9a-fA-F]{2})$/.exec(cleaned);
  if (!match) return null;
  const line = Number(match[1]);
  if (!Number.isInteger(line) || line < 1) return null;
  return { line, hash: match[2].toLowerCase() };
}

function formatNearbyAnchors(lines: string[], targetLine: number, radius = 3): string {
  if (lines.length === 0) return '(file is empty)';
  const center = Math.min(Math.max(1, targetLine), lines.length);
  const from = targetLine > lines.length ? Math.max(1, lines.length - radius * 2) : Math.max(1, center - radius);
  const to = Math.min(lines.length, center + radius);
  return lines
    .slice(from - 1, to)
    .map((line, i) => `${from + i}:${computeLineHash(line)}| ${line}`)
    .join('\n');
}

interface AnchoredHunkInput {
  start_anchor?: unknown;
  end_anchor?: unknown;
  new_text?: unknown;
}

interface ValidatedHunk {
  startIdx: number;
  endIdx: number;
  newText: string;
}

function validateAnchoredHunks(
  hunks: AnchoredHunkInput[],
  fileLines: string[],
  relPath: string
): { hunks: ValidatedHunk[] } | { error: string } {
  const validated: ValidatedHunk[] = [];

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    const startRaw = typeof hunk?.start_anchor === 'string' ? hunk.start_anchor : String(hunk?.start_anchor ?? '');
    const start = parseLineAnchor(startRaw);
    if (!start) {
      return {
        error: `Invalid start_anchor "${startRaw}" (expected format "line:hh", e.g. "42:a3"). Call read_file to get current line anchors.`,
      };
    }

    const hasEnd = hunk?.end_anchor !== undefined && hunk?.end_anchor !== null && String(hunk.end_anchor).trim() !== '';
    const endRaw = hasEnd ? String(hunk.end_anchor) : startRaw;
    const end = hasEnd ? parseLineAnchor(endRaw) : start;
    if (!end) {
      return {
        error: `Invalid end_anchor "${endRaw}" (expected format "line:hh", e.g. "48:0f"). Call read_file to get current line anchors.`,
      };
    }

    if (hunk?.new_text === undefined || hunk?.new_text === null) {
      return { error: `Missing new_text for anchor ${startRaw} (pass "" to delete anchored lines).` };
    }

    if (start.line > fileLines.length) {
      return {
        error: `Stale anchor ${start.line}:${start.hash} in ${relPath}: file only has ${fileLines.length} lines.\nNearby current anchors:\n${formatNearbyAnchors(fileLines, start.line)}`,
      };
    }

    if (end.line > fileLines.length) {
      return {
        error: `Stale anchor ${end.line}:${end.hash} in ${relPath}: file only has ${fileLines.length} lines.\nNearby current anchors:\n${formatNearbyAnchors(fileLines, end.line)}`,
      };
    }

    if (end.line < start.line) {
      return {
        error: `Invalid anchor range ${start.line}:${start.hash}..${end.line}:${end.hash}: end_anchor must be >= start_anchor.`,
      };
    }

    const actualStartHash = computeLineHash(fileLines[start.line - 1]);
    if (actualStartHash !== start.hash) {
      return {
        error: `Stale anchor ${start.line}:${start.hash} in ${relPath} (current anchor is ${start.line}:${actualStartHash}). File may have changed; re-check anchors and retry.\nNearby current anchors:\n${formatNearbyAnchors(fileLines, start.line)}`,
      };
    }

    if (hasEnd) {
      const actualEndHash = computeLineHash(fileLines[end.line - 1]);
      if (actualEndHash !== end.hash) {
        return {
          error: `Stale anchor ${end.line}:${end.hash} in ${relPath} (current anchor is ${end.line}:${actualEndHash}). File may have changed; re-check anchors and retry.\nNearby current anchors:\n${formatNearbyAnchors(fileLines, end.line)}`,
        };
      }
    }

    validated.push({
      startIdx: start.line - 1,
      endIdx: end.line,
      newText: String(hunk.new_text),
    });
  }

  // Verify no overlapping ranges before applying
  const byStartAsc = [...validated].sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
  for (let i = 0; i < byStartAsc.length - 1; i++) {
    if (byStartAsc[i].endIdx > byStartAsc[i + 1].startIdx) {
      return {
        error: `Overlapping anchored edits: lines ${byStartAsc[i].startIdx + 1}-${byStartAsc[i].endIdx} and ${byStartAsc[i + 1].startIdx + 1}-${byStartAsc[i + 1].endIdx}.`,
      };
    }
  }

  // Sort bottom-to-top so applying each hunk does not shift earlier line indices
  validated.sort((a, b) => b.startIdx - a.startIdx || b.endIdx - a.endIdx);
  return { hunks: validated };
}

export const readFileTool: AgentTool = {
  name: 'read_file',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a text file from the workspace. Each line is prefixed with a line:hash anchor (e.g. "42:a3| ") you can pass to edit_file to avoid re-quoting code. Use start_line and end_line for large files.',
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
    const blocked = checkBaselineFilePath(filePathArg, ctx, toolCallId, this.name);
    if (blocked) return blocked;
    const { absPath, relPath, realPath } = resolveWorkspacePath(ctx.workspacePath, filePathArg);
    const blockedAbs = checkBaselineFilePath(absPath, ctx, toolCallId, this.name);
    if (blockedAbs) return blockedAbs;
    const blockedReal = checkBaselineFilePath(realPath, ctx, toolCallId, this.name);
    if (blockedReal) return blockedReal;
    const { content: raw } = await readWorkspaceFile(ctx.workspacePath, filePathArg, 'utf8');
    const lines = raw.split(/\r?\n/);

    const start = Math.max(1, Number(args.start_line ?? 1) || 1);
    const maxSpan = 400;
    const requestedEnd = args.end_line ? Number(args.end_line) : Math.min(lines.length, start + maxSpan - 1);
    const end = Math.min(lines.length, Math.max(start, requestedEnd));

    const numbered = lines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}:${computeLineHash(line)}| ${line}`)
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
    const blocked = checkBaselineFilePath(filePathArg, ctx, toolCallId, this.name);
    if (blocked) return blocked;
    const { absPath, relPath, realPath } = resolveWorkspacePath(ctx.workspacePath, filePathArg);
    const blockedAbs = checkBaselineFilePath(absPath, ctx, toolCallId, this.name);
    if (blockedAbs) return blockedAbs;
    const blockedReal = checkBaselineFilePath(realPath, ctx, toolCallId, this.name);
    if (blockedReal) return blockedReal;

    let prevContent = '';
    let existed = true;
    try {
      prevContent = (await readWorkspaceFile(ctx.workspacePath, filePathArg, 'utf8')).content;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        existed = false;
      } else {
        throw err;
      }
    }

    await writeWorkspaceFile(ctx.workspacePath, filePathArg, nextContent, 'utf8');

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
        'Edit an existing file using line-hash anchors from read_file (preferred to avoid re-quoting code) or search-and-replace. Anchored: pass start_anchor (and optional end_anchor) like "42:a3" with new_text, or pass edits for multiple hunks. Search-and-replace: pass old_text and new_text.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file.' },
          start_anchor: {
            type: 'string',
            description: 'Optional start line anchor from read_file (e.g. "42:a3"). Replaces that line, or start_anchor..end_anchor inclusive.',
          },
          end_anchor: {
            type: 'string',
            description: 'Optional inclusive end line anchor from read_file (e.g. "48:0f"). Defaults to start_anchor.',
          },
          edits: {
            type: 'array',
            description: 'Optional list of anchored edits verified against the original file and applied atomically.',
            items: {
              type: 'object',
              properties: {
                start_anchor: { type: 'string', description: 'Start line anchor from read_file (e.g. "42:a3").' },
                end_anchor: { type: 'string', description: 'Optional inclusive end line anchor.' },
                new_text: { type: 'string', description: 'Replacement text (pass "" to delete anchored lines).' },
              },
              required: ['start_anchor', 'new_text'],
            },
          },
          old_text: { type: 'string', description: 'Exact text snippet to find in search-and-replace mode.' },
          new_text: { type: 'string', description: 'Replacement text (pass "" to delete anchored lines).' },
          replace_all: {
            type: 'boolean',
            description: 'Optional. If true, replaces all occurrences of old_text.',
          },
        },
        required: ['path'],
      },
    },
  },
  describeAction: (args) => `Edit ${String(args.path ?? 'file')}`,
  async execute(args, ctx, toolCallId) {
    const filePathArg = String(args.path ?? '');
    const hasEditsList = Array.isArray(args.edits);
    const hasStartAnchor =
      args.start_anchor !== undefined && args.start_anchor !== null && String(args.start_anchor).trim() !== '';
    const hasEndAnchor =
      args.end_anchor !== undefined && args.end_anchor !== null && String(args.end_anchor).trim() !== '';

    const blocked = checkBaselineFilePath(filePathArg, ctx, toolCallId, this.name);
    if (blocked) return blocked;
    const { absPath, relPath, realPath } = resolveWorkspacePath(ctx.workspacePath, filePathArg);
    const blockedAbs = checkBaselineFilePath(absPath, ctx, toolCallId, this.name);
    if (blockedAbs) return blockedAbs;
    const blockedReal = checkBaselineFilePath(realPath, ctx, toolCallId, this.name);
    if (blockedReal) return blockedReal;

    if (hasEditsList || hasStartAnchor || hasEndAnchor) {
      if (!hasEditsList && !hasStartAnchor && hasEndAnchor) {
        return {
          toolCallId,
          name: this.name,
          filePath: relPath,
          isError: true,
          content: 'end_anchor requires start_anchor.',
        };
      }
      const rawHunks: AnchoredHunkInput[] = hasEditsList
        ? (args.edits as AnchoredHunkInput[])
        : [{ start_anchor: args.start_anchor, end_anchor: args.end_anchor, new_text: args.new_text }];

      if (rawHunks.length === 0) {
        return {
          toolCallId,
          name: this.name,
          filePath: relPath,
          isError: true,
          content: 'edits cannot be empty.',
        };
      }

      const original = (await readWorkspaceFile(ctx.workspacePath, filePathArg, 'utf8')).content;
      const eol = original.includes('\r\n') ? '\r\n' : '\n';
      const fileLines = original.split(/\r?\n/);

      const check = validateAnchoredHunks(rawHunks, fileLines, relPath);
      if ('error' in check) {
        return {
          toolCallId,
          name: this.name,
          filePath: relPath,
          isError: true,
          content: check.error,
        };
      }

      const nextLines = [...fileLines];
      for (const hunk of check.hunks) {
        const replacementLines = hunk.newText === '' ? [] : hunk.newText.split(/\r?\n/);
        nextLines.splice(hunk.startIdx, hunk.endIdx - hunk.startIdx, ...replacementLines);
      }

      const updated = nextLines.join(eol);
      await writeWorkspaceFile(ctx.workspacePath, filePathArg, updated, 'utf8');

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
    }

    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');
    const replaceAll = Boolean(args.replace_all);

    if (!oldText) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: 'Provide either start_anchor (or edits) with new_text, or non-empty old_text with new_text. Use write_file to create or replace an entire file.',
      };
    }

    const original = (await readWorkspaceFile(ctx.workspacePath, filePathArg, 'utf8')).content;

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

    await writeWorkspaceFile(ctx.workspacePath, filePathArg, updated, 'utf8');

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
    const blocked = checkBaselineFilePath(dirArg, ctx, toolCallId, this.name);
    if (blocked) return blocked;
    const maxDepth = Math.min(4, Math.max(1, Number(args.max_depth ?? 2) || 2));
    const { absPath, relPath, realPath } = resolveWorkspacePath(ctx.workspacePath, dirArg);
    const blockedAbs = checkBaselineFilePath(absPath, ctx, toolCallId, this.name);
    if (blockedAbs) return blockedAbs;
    const blockedReal = checkBaselineFilePath(realPath, ctx, toolCallId, this.name);
    if (blockedReal) return blockedReal;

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
        if (entry.isSymbolicLink() && !isPathInsideWorkspace(ctx.workspacePath, path.join(currentAbs, entry.name))) {
          continue;
        }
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

    await walk(realPath, 1, '');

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
