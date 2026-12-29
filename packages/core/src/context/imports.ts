import path from 'node:path';

/**
 * Raw import statements of TS/JS, Python and GDScript files, found with regexes after comments and
 * string contents are masked (so code quoted in a string or a comment is not taken for an import).
 * `code-graph.ts` turns them into workspace files.
 */

export type ImportLang = 'js' | 'py' | 'gd';

export interface ImportRef {
  /**
   * `path`: a JS specifier or a GDScript resource path; `module`: Python `import a.b`;
   * `from`: Python `from a.b import …`; `class`: GDScript `extends SomeClass`.
   */
  kind: 'path' | 'module' | 'from' | 'class';
  spec: string;
  /** Imported names; `default` for a default import, `*` when the whole module is imported. */
  names: string[];
}

export interface FileImports {
  refs: ImportRef[];
  /** GDScript `class_name`, which other scripts can extend without a path. */
  className?: string;
}

export interface PackageInfo {
  name: string;
  /** Entry files by export key (`.`, `./sub`), in the order they should be tried. */
  entries: Array<{ key: string; targets: string[] }>;
}

export function importLang(relPath: string): ImportLang | null {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (/^\.(?:[mc]?[jt]s|[jt]sx)$/.test(ext)) return 'js';
  if (ext === '.py' || ext === '.pyi') return 'py';
  return ext === '.gd' ? 'gd' : null;
}

export function isImportSource(relPath: string): boolean {
  return importLang(relPath) !== null;
}

// Comments, then template / normal strings, then regex literals (only where a value can start)
const JS_TOKENS =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`(?:\\[\s\S]|[^`\\])*`|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|\/(?<=(?:[=(,:!&|?;{}[\n]|=>|\breturn)[ \t]*\/)(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//g;
const HASH_TOKENS =
  /#[^\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"/g;

/** Replaces comments with a space and each string with `"<index>"` into `strings`. */
function mask(content: string, tokens: RegExp): { code: string; strings: string[] } {
  const strings: string[] = [];
  const code = content.replace(tokens, (tok) => {
    if (tok[0] === '#' || tok[0] === '/') return ' ';
    const quote = /^("""|''')/.test(tok) ? 3 : 1;
    strings.push(tok.slice(quote, -quote));
    return `"${strings.length - 1}"`;
  });
  return { code, strings };
}

/** Names of `a, b as c, type D` as the imported module knows them. */
function listedNames(list: string): string[] {
  return list
    .split(',')
    .map((part) => part.trim().replace(/^type\s+(?!as\b)/, '').split(/\s+as\s+/)[0].trim())
    .filter((name) => /^[\w$]+$/.test(name));
}

function clauseNames(clause: string): string[] {
  const names: string[] = [];
  const braces = /\{([^}]*)\}/.exec(clause);
  if (braces) names.push(...listedNames(braces[1]));
  const outside = clause.replace(/\{[^}]*\}/, '');
  if (outside.includes('*')) names.push('*');
  if (/^\s*(?:type\s+)?(?!type\b)[A-Za-z_$][\w$]*/.test(outside)) names.push('default');
  return names;
}

function jsImports(content: string): FileImports {
  if (!/\b(?:import|require|from)\b/.test(content)) return { refs: [] };
  const { code, strings } = mask(content, JS_TOKENS);
  const refs: ImportRef[] = [];
  const add = (index: string, names: string[]) => {
    const spec = strings[Number(index)];
    if (spec && !spec.includes('${')) refs.push({ kind: 'path', spec, names });
  };
  for (const m of code.matchAll(/(?<![.\w$])import\s*(?:([\w$*{}\s,]+?)\s*from\s*)?"(\d+)"/g)) {
    add(m[2], m[1] ? clauseNames(m[1]) : ['*']);
  }
  for (const m of code.matchAll(/(?<![.\w$])export\s*(?:type\s*)?(\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*"(\d+)"/g)) {
    add(m[2], m[1].startsWith('*') ? ['*'] : listedNames(m[1].slice(1, -1)));
  }
  for (const m of code.matchAll(/(?<![.\w$])(?:import|require)\s*\(\s*"(\d+)"\s*[,)]/g)) add(m[1], ['*']);
  return { refs };
}

function pyImports(content: string): FileImports {
  const code = mask(content, HASH_TOKENS).code.replace(/\\\r?\n/g, ' ');
  const refs: ImportRef[] = [];
  for (const m of code.matchAll(/^[ \t]*import[ \t]+([^\n;]+)/gm)) {
    for (const part of m[1].split(',')) {
      const spec = part.trim().split(/\s+as\s+/)[0].trim();
      if (/^[\w.]+$/.test(spec)) refs.push({ kind: 'module', spec, names: ['*'] });
    }
  }
  for (const m of code.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]*(?:\(([^)]*)\)|([^\n;]+))/gm)) {
    const list = m[2] ?? m[3];
    refs.push({ kind: 'from', spec: m[1], names: list.trim() === '*' ? ['*'] : listedNames(list) });
  }
  return { refs };
}

function gdImports(content: string): FileImports {
  const { code, strings } = mask(content, HASH_TOKENS);
  const refs: ImportRef[] = [];
  const paths = /(?:(?<![.\w])(?:preload|load)|\bResourceLoader\s*\.\s*load)\s*\(\s*"(\d+)"|\bextends\s+"(\d+)"/g;
  for (const m of code.matchAll(paths)) {
    const spec = strings[Number(m[1] ?? m[2])];
    if (spec) refs.push({ kind: 'path', spec, names: ['*'] });
  }
  for (const m of code.matchAll(/\bextends\s+([A-Za-z_]\w*)/g)) refs.push({ kind: 'class', spec: m[1], names: ['*'] });
  const className = /^\s*class_name\s+(\w+)/m.exec(code)?.[1];
  return { refs, ...(className ? { className } : {}) };
}

export function extractImports(relPath: string, content: string): FileImports | undefined {
  switch (importLang(relPath)) {
    case 'js':
      return jsImports(content);
    case 'py':
      return pyImports(content);
    case 'gd':
      return gdImports(content);
    default:
      return undefined;
  }
}

/** Every file path in an `exports` value (a string, conditions, or a list), in order. */
function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(exportTargets);
  return [];
}

export function parsePackageJson(content: string): PackageInfo | undefined {
  let data: Record<string, unknown> | null;
  try {
    data = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (!data || typeof data.name !== 'string' || !data.name) return undefined;
  const entries: PackageInfo['entries'] = [];
  const exp = data.exports;
  const keys = exp && typeof exp === 'object' && !Array.isArray(exp) ? Object.keys(exp) : [];
  if (keys.some((k) => k.startsWith('.'))) {
    for (const key of keys) entries.push({ key, targets: exportTargets((exp as Record<string, unknown>)[key]) });
  } else if (exp) {
    entries.push({ key: '.', targets: exportTargets(exp) });
  }
  const main = [data.types, data.module, data.main].filter((v): v is string => typeof v === 'string');
  if (main.length > 0) entries.push({ key: '.', targets: main });
  return { name: data.name, entries };
}
