import {
  formatDocumentSymbols,
  formatLocations,
  isUriInsideWorkspace,
  MAX_LSP_SYMBOL_RESULTS,
} from '../lsp/format.js';
import { isSandboxActive, resolveWorkspacePath, type AgentTool } from './types.js';

export const LSP_SYMBOLS_TOOL_NAME = 'lsp_symbols';
export const LSP_DEFINITION_TOOL_NAME = 'lsp_definition';
export const LSP_REFERENCES_TOOL_NAME = 'lsp_references';

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

function parsePositionArgs(args: Record<string, unknown>): { line: number; column: number } | { error: string } {
  const line = parsePositiveInt(args.line);
  const column = parsePositiveInt(args.column ?? args.col ?? args.character);
  if (!line || !column) {
    return {
      error: 'Both "line" and "column" must be 1-based positive integers (e.g. line: 12, column: 5).',
    };
  }
  return { line, column };
}

/** Read-only outline of a file's symbols via the workspace's language server. */
export const lspSymbolsTool: AgentTool = {
  name: LSP_SYMBOLS_TOOL_NAME,
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: LSP_SYMBOLS_TOOL_NAME,
      description:
        'List the symbol outline (functions, classes, methods, types) of a file using the language server (up to 40 results).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
        },
        required: ['path'],
      },
    },
  },
  describeAction: (args) => `LSP outline: ${String(args.path ?? '')}`,
  async execute(args, ctx, toolCallId) {
    const reply = (content: string, isError = false) => ({
      toolCallId,
      name: LSP_SYMBOLS_TOOL_NAME,
      isError,
      content,
    });
    const lsp = ctx.diagnostics;
    if (!lsp) return reply('Language server support is not available.', true);

    const filePath = String(args.path ?? '').trim();
    if (!filePath) return reply('The "path" argument is required.', true);

    const { absPath, relPath } = resolveWorkspacePath(ctx.workspacePath, filePath);
    const result = await lsp.documentSymbols(ctx.workspacePath, absPath, ctx.signal);
    if (result.status !== 'ok') return reply(result.message, true);

    const formatted = formatDocumentSymbols(relPath, result.symbols, MAX_LSP_SYMBOL_RESULTS);
    return reply(formatted.text, false);
  },
};

/** Read-only jump-to-definition at a 1-based file:line:column location. */
export const lspDefinitionTool: AgentTool = {
  name: LSP_DEFINITION_TOOL_NAME,
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: LSP_DEFINITION_TOOL_NAME,
      description:
        'Jump to the definition(s) of the symbol at a 1-based file:line:column position using the language server (up to 40 results).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          line: { type: 'integer', description: '1-based line number of the symbol.' },
          column: { type: 'integer', description: '1-based column number of the symbol.' },
        },
        required: ['path', 'line', 'column'],
      },
    },
  },
  describeAction: (args) =>
    `LSP definition: ${String(args.path ?? '')}:${String(args.line ?? '?')}:${String(args.column ?? args.col ?? '?')}`,
  async execute(args, ctx, toolCallId) {
    const reply = (content: string, isError = false) => ({
      toolCallId,
      name: LSP_DEFINITION_TOOL_NAME,
      isError,
      content,
    });
    const lsp = ctx.diagnostics;
    if (!lsp) return reply('Language server support is not available.', true);

    const filePath = String(args.path ?? '').trim();
    if (!filePath) return reply('The "path" argument is required.', true);

    const pos = parsePositionArgs(args);
    if ('error' in pos) return reply(pos.error, true);

    const { absPath } = resolveWorkspacePath(ctx.workspacePath, filePath);
    const result = await lsp.definition(
      ctx.workspacePath,
      absPath,
      pos.line - 1,
      pos.column - 1,
      ctx.signal
    );
    if (result.status !== 'ok') return reply(result.message, true);

    const locations = isSandboxActive(ctx.sandbox)
      ? result.locations.filter((loc) => isUriInsideWorkspace(loc.uri, ctx.workspacePath))
      : result.locations;
    const formatted = formatLocations(
      locations,
      ctx.workspacePath,
      MAX_LSP_SYMBOL_RESULTS,
      'definitions'
    );
    return reply(formatted.text, false);
  },
};

/** Read-only find-references at a 1-based file:line:column location. */
export const lspReferencesTool: AgentTool = {
  name: LSP_REFERENCES_TOOL_NAME,
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: LSP_REFERENCES_TOOL_NAME,
      description:
        'Find usages/references of the symbol at a 1-based file:line:column position using the language server (up to 40 results).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          line: { type: 'integer', description: '1-based line number of the symbol.' },
          column: { type: 'integer', description: '1-based column number of the symbol.' },
          include_declaration: {
            type: 'boolean',
            description: 'Include the declaration itself in results (default true).',
          },
        },
        required: ['path', 'line', 'column'],
      },
    },
  },
  describeAction: (args) =>
    `LSP references: ${String(args.path ?? '')}:${String(args.line ?? '?')}:${String(args.column ?? args.col ?? '?')}`,
  async execute(args, ctx, toolCallId) {
    const reply = (content: string, isError = false) => ({
      toolCallId,
      name: LSP_REFERENCES_TOOL_NAME,
      isError,
      content,
    });
    const lsp = ctx.diagnostics;
    if (!lsp) return reply('Language server support is not available.', true);

    const filePath = String(args.path ?? '').trim();
    if (!filePath) return reply('The "path" argument is required.', true);

    const pos = parsePositionArgs(args);
    if ('error' in pos) return reply(pos.error, true);

    const includeDeclaration = args.include_declaration !== false;
    const { absPath } = resolveWorkspacePath(ctx.workspacePath, filePath);
    const result = await lsp.references(
      ctx.workspacePath,
      absPath,
      pos.line - 1,
      pos.column - 1,
      { includeDeclaration, signal: ctx.signal }
    );
    if (result.status !== 'ok') return reply(result.message, true);

    const locations = isSandboxActive(ctx.sandbox)
      ? result.locations.filter((loc) => isUriInsideWorkspace(loc.uri, ctx.workspacePath))
      : result.locations;
    const formatted = formatLocations(
      locations,
      ctx.workspacePath,
      MAX_LSP_SYMBOL_RESULTS,
      'references'
    );
    return reply(formatted.text, false);
  },
};

export const lspSymbolTools: AgentTool[] = [lspSymbolsTool, lspDefinitionTool, lspReferencesTool];
