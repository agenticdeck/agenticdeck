import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluatePermission,
  formatDocumentSymbols,
  formatLocations,
  GitService,
  lspDefinitionTool,
  LspManager,
  lspReferencesTool,
  lspSymbolsTool,
  MAX_LSP_SYMBOL_RESULTS,
  normalizeLocations,
  type LanguageServerDefinition,
  type ToolContext,
} from '../src/index.js';

const MOCK_SYMBOL_LSP_SCRIPT = `
const { pathToFileURL } = require('node:url');
let buffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}

function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({
      id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          documentSymbolProvider: true,
          definitionProvider: true,
          referencesProvider: true,
        },
      },
    });
    return;
  }
  if (method === 'shutdown') {
    send({ id, result: null });
    return;
  }
  if (method === 'exit') {
    process.exit(0);
  }
  if (method === 'textDocument/documentSymbol') {
    const uri = params.textDocument.uri;
    if (uri.includes('slow.sym')) {
      // Intentionally never reply so the client hits its tight request timeout
      return;
    }
    if (uri.includes('many.sym')) {
      const symbols = Array.from({ length: 55 }, (_, i) => ({
        name: 'fn_' + String(i).padStart(2, '0'),
        kind: 12,
        range: { start: { line: i, character: 0 }, end: { line: i, character: 10 } },
        selectionRange: { start: { line: i, character: 0 }, end: { line: i, character: 5 } },
      }));
      send({ id, result: symbols });
      return;
    }
    if (uri.includes('flat.sym')) {
      send({
        id,
        result: [
          {
            name: 'FLAT_CONST',
            kind: 14,
            containerName: 'Config',
            location: { uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 15 } } },
          },
        ],
      });
      return;
    }
    send({
      id,
      result: [
        {
          name: 'Engine',
          detail: 'class',
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: 12, character: 1 } },
          selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
          children: [
            {
              name: 'start',
              detail: '(): void',
              kind: 6,
              range: { start: { line: 2, character: 2 }, end: { line: 6, character: 3 } },
              selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 7 } },
            },
          ],
        },
        {
          name: 'boot',
          kind: 12,
          range: { start: { line: 14, character: 0 }, end: { line: 18, character: 1 } },
          selectionRange: { start: { line: 14, character: 9 }, end: { line: 14, character: 13 } },
        },
      ],
    });
    return;
  }
  if (method === 'textDocument/definition') {
    const uri = params.textDocument.uri;
    const { line, character } = params.position;
    if (uri.includes('slow.sym')) return;
    // Return a LocationLink when querying line 4 (1-based line 5), else a Location
    if (line === 4) {
      send({
        id,
        result: [
          {
            targetUri: uri.replace('caller.sym', 'target.sym'),
            targetRange: { start: { line: 9, character: 0 }, end: { line: 15, character: 1 } },
            targetSelectionRange: { start: { line: 9, character: 16 }, end: { line: 9, character: 24 } },
          },
        ],
      });
      return;
    }
    send({
      id,
      result: {
        uri,
        range: { start: { line: line + 10, character }, end: { line: line + 10, character: character + 4 } },
      },
    });
    return;
  }
  if (method === 'textDocument/references') {
    const uri = params.textDocument.uri;
    if (uri.includes('slow.sym')) return;
    if (uri.includes('many.sym')) {
      const refs = Array.from({ length: 50 }, (_, i) => ({
        uri,
        range: { start: { line: i, character: 2 }, end: { line: i, character: 8 } },
      }));
      send({ id, result: refs });
      return;
    }
    const includeDecl = Boolean(params.context && params.context.includeDeclaration);
    const out = [
      { uri, range: { start: { line: 15, character: 4 }, end: { line: 15, character: 9 } } },
      { uri, range: { start: { line: 15, character: 4 }, end: { line: 15, character: 9 } } }, // duplicate
      { uri: uri.replace('app.sym', 'other.sym'), range: { start: { line: 3, character: 1 }, end: { line: 3, character: 6 } } },
    ];
    if (includeDecl) {
      out.unshift({ uri, range: { start: { line: 2, character: 2 }, end: { line: 2, character: 7 } } });
    }
    send({ id, result: out });
    return;
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\\r\\n\\r\\n');
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
    const end = headerEnd + 4 + length;
    if (buffer.length < end) return;
    const message = JSON.parse(buffer.subarray(headerEnd + 4, end).toString('utf8'));
    buffer = buffer.subarray(end);
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const managers: LspManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) m.dispose();
  for (const d of tempDirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function setupMockServer(requestMs = 2000): Promise<{ dir: string; lsp: LspManager; ctx: ToolContext }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-lsp-sym-'));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, 'mock-lsp.cjs');
  await fs.writeFile(scriptPath, MOCK_SYMBOL_LSP_SCRIPT, 'utf8');

  const server: LanguageServerDefinition = {
    id: 'mock-sym',
    label: 'MockSym',
    languages: { '.sym': 'sym' },
    command: process.execPath,
    args: [scriptPath],
    installHint: 'mock server',
  };

  const lsp = new LspManager({ servers: [server], requestMs, initializeMs: 5000 });
  managers.push(lsp);

  const ctx: ToolContext = {
    workspacePath: dir,
    sessionId: 'sess_sym',
    turnId: 'turn_sym',
    overflowDir: os.tmpdir(),
    git: new GitService(),
    diagnostics: lsp,
  };
  return { dir, lsp, ctx };
}

describe('LSP symbol formatting helpers', () => {
  it('normalizes Location, Location[] and LocationLink[] responses', () => {
    const uri = pathToFileURL('/tmp/a.ts').href;
    expect(
      normalizeLocations({
        uri,
        range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
      })
    ).toHaveLength(1);

    const fromLinks = normalizeLocations([
      {
        targetUri: uri,
        targetRange: { start: { line: 10, character: 0 }, end: { line: 20, character: 1 } },
        targetSelectionRange: { start: { line: 10, character: 4 }, end: { line: 10, character: 12 } },
      },
    ]);
    expect(fromLinks).toEqual([
      {
        uri,
        range: { start: { line: 10, character: 4 }, end: { line: 10, character: 12 } },
      },
    ]);
  });

  it('truncates document symbols and locations cleanly at MAX_LSP_SYMBOL_RESULTS (40)', () => {
    const symbols = Array.from({ length: 45 }, (_, i) => ({
      name: `sym_${i}`,
      kind: 12,
      range: { start: { line: i, character: 0 }, end: { line: i, character: 5 } },
      selectionRange: { start: { line: i, character: 0 }, end: { line: i, character: 5 } },
    }));
    const symOut = formatDocumentSymbols('big.ts', symbols);
    expect(symOut.total).toBe(45);
    expect(symOut.truncated).toBe(true);
    expect(symOut.text).toContain(`... and ${45 - MAX_LSP_SYMBOL_RESULTS} more symbols (truncated to ${MAX_LSP_SYMBOL_RESULTS})`);

    const root = path.resolve(os.tmpdir(), 'ws-fmt');
    const fileUri = pathToFileURL(path.join(root, 'src', 'a.ts')).href;
    const locs = Array.from({ length: 44 }, (_, i) => ({
      uri: fileUri,
      range: { start: { line: i, character: 0 }, end: { line: i, character: 3 } },
    }));
    const locOut = formatLocations(locs, root, MAX_LSP_SYMBOL_RESULTS, 'references');
    expect(locOut.total).toBe(44);
    expect(locOut.truncated).toBe(true);
    expect(locOut.text).toContain('src/a.ts:1:1');
    expect(locOut.text).toContain(`... and 4 more references (truncated to ${MAX_LSP_SYMBOL_RESULTS})`);
  });
});

describe('Native LSP symbol tools (lsp_symbols, lsp_definition, lsp_references)', () => {
  it('returns hierarchical and flat document outlines via lsp_symbols', async () => {
    const { dir, ctx } = await setupMockServer();
    await fs.writeFile(path.join(dir, 'app.sym'), 'class Engine {\n  start() {}\n}\n', 'utf8');
    await fs.writeFile(path.join(dir, 'flat.sym'), 'const FLAT_CONST = 1;\n', 'utf8');

    const res = await lspSymbolsTool.execute({ path: 'app.sym' }, ctx, 'call_sym_1');
    expect(res.isError).toBe(false);
    expect(res.content).toContain('Symbols in app.sym (3):');
    expect(res.content).toContain('class Engine (L1-13) — class');
    expect(res.content).toContain('  method start (L3-7) — (): void');
    expect(res.content).toContain('function boot (L15-19)');

    const flat = await lspSymbolsTool.execute({ path: 'flat.sym' }, ctx, 'call_sym_2');
    expect(flat.isError).toBe(false);
    expect(flat.content).toContain('constant FLAT_CONST in Config (L3)');
  });

  it('resolves Location and LocationLink definitions at 1-based file:line:column', async () => {
    const { dir, ctx } = await setupMockServer();
    await fs.writeFile(path.join(dir, 'caller.sym'), 'line1\nline2\nline3\nline4\ncallTarget()\n', 'utf8');
    await fs.writeFile(path.join(dir, 'target.sym'), 'export function target() {}\n', 'utf8');

    // Line 5 (0-based 4) returns a LocationLink pointing to target.sym:10:17
    const linkDef = await lspDefinitionTool.execute(
      { path: 'caller.sym', line: 5, column: 3 },
      ctx,
      'call_def_1'
    );
    expect(linkDef.isError).toBe(false);
    expect(linkDef.content).toBe('target.sym:10:17');

    // Line 2 (0-based 1), column 4 (0-based 3) returns Location at line+10 -> 1-based line 12, col 4
    const locDef = await lspDefinitionTool.execute(
      { path: 'caller.sym', line: 2, column: 4 },
      ctx,
      'call_def_2'
    );
    expect(locDef.isError).toBe(false);
    expect(locDef.content).toBe('caller.sym:12:4');
  });

  it('finds deduplicated references and respects include_declaration', async () => {
    const { dir, ctx } = await setupMockServer();
    await fs.writeFile(path.join(dir, 'app.sym'), 'class Engine {}\n', 'utf8');
    await fs.writeFile(path.join(dir, 'other.sym'), 'new Engine()\n', 'utf8');

    const withDecl = await lspReferencesTool.execute(
      { path: 'app.sym', line: 3, column: 3 },
      ctx,
      'call_ref_1'
    );
    expect(withDecl.isError).toBe(false);
    expect(withDecl.content.split('\n')).toEqual(['app.sym:3:3', 'app.sym:16:5', 'other.sym:4:2']);

    const withoutDecl = await lspReferencesTool.execute(
      { path: 'app.sym', line: 3, column: 3, include_declaration: false },
      ctx,
      'call_ref_2'
    );
    expect(withoutDecl.isError).toBe(false);
    expect(withoutDecl.content.split('\n')).toEqual(['app.sym:16:5', 'other.sym:4:2']);
  });

  it('truncates large symbol and reference responses to 40 results', async () => {
    const { dir, ctx } = await setupMockServer();
    await fs.writeFile(path.join(dir, 'many.sym'), 'many symbols\n', 'utf8');

    const symRes = await lspSymbolsTool.execute({ path: 'many.sym' }, ctx, 'call_many_sym');
    expect(symRes.isError).toBe(false);
    expect(symRes.content).toContain('... and 15 more symbols (truncated to 40)');

    const refRes = await lspReferencesTool.execute(
      { path: 'many.sym', line: 1, column: 1 },
      ctx,
      'call_many_ref'
    );
    expect(refRes.isError).toBe(false);
    expect(refRes.content).toContain('... and 10 more references (truncated to 40)');
  });

  it('falls back cleanly on tight request timeouts without killing the language server', async () => {
    const { dir, lsp, ctx } = await setupMockServer(120);
    await fs.writeFile(path.join(dir, 'slow.sym'), 'hangs\n', 'utf8');
    await fs.writeFile(path.join(dir, 'app.sym'), 'ok\n', 'utf8');

    const timedOut = await lspSymbolsTool.execute({ path: 'slow.sym' }, ctx, 'call_slow');
    expect(timedOut.isError).toBe(true);
    expect(timedOut.content).toMatch(/did not answer|timed out/i);
    // Server should remain alive for subsequent fast queries
    expect(lsp.runningCount).toBe(1);

    const fast = await lspSymbolsTool.execute({ path: 'app.sym' }, ctx, 'call_fast');
    expect(fast.isError).toBe(false);
    expect(fast.content).toContain('class Engine');
  });

  it('validates arguments, enforces workspace boundaries, and reports server availability', async () => {
    const { dir, lsp, ctx } = await setupMockServer();
    expect(await lsp.hasAvailableServer(dir)).toBe(true);

    const missingLsp = new LspManager({
      servers: [
        {
          id: 'missing',
          label: 'Missing',
          languages: { '.zzz': 'zzz' },
          command: 'local-code-definitely-not-installed-lsp',
          installHint: 'n/a',
        },
      ],
    });
    managers.push(missingLsp);
    expect(await missingLsp.hasAvailableServer(dir)).toBe(false);

    const badPos = await lspDefinitionTool.execute(
      { path: 'app.sym', line: 0, column: 1 },
      ctx,
      'call_bad_pos'
    );
    expect(badPos.isError).toBe(true);
    expect(badPos.content).toContain('1-based positive integers');

    await expect(
      lspSymbolsTool.execute({ path: '../outside.sym' }, ctx, 'call_escape')
    ).rejects.toThrow('escapes the active workspace boundary');

    // Workspace path deny rules apply to LSP symbol tools via toolTargets
    const denyRules = [{ id: 'r1', kind: 'path' as const, action: 'deny' as const, pattern: 'secrets/**', createdAt: 1 }];
    expect(evaluatePermission(denyRules, 'lsp_symbols', { path: 'secrets/keys.ts' }, dir).verdict).toBe('deny');
    expect(evaluatePermission(denyRules, 'lsp_definition', { path: 'secrets/keys.ts', line: 1, column: 1 }, dir).verdict).toBe('deny');
    expect(evaluatePermission(denyRules, 'lsp_references', { path: 'secrets/keys.ts', line: 1, column: 1 }, dir).verdict).toBe('deny');
  });
});
