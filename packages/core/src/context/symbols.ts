import path from 'node:path';

/**
 * Exported / top-level symbols of source files, found with line regexes. Shared by the repo map,
 * the workspace scan and search by meaning.
 */

type Lang = 'js' | 'py' | 'go' | 'rust' | 'gd' | 'cfamily';

const LANG_BY_EXT: Record<string, Lang> = {
  '.ts': 'js',
  '.tsx': 'js',
  '.mts': 'js',
  '.cts': 'js',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'py',
  '.go': 'go',
  '.rs': 'rust',
  '.gd': 'gd',
  '.cs': 'cfamily',
  '.java': 'cfamily',
  '.kt': 'cfamily',
};

/** True for files whose symbols are parsed (also the files searched for a symbol's name). */
export function isCodeFile(relPath: string): boolean {
  return LANG_BY_EXT[path.extname(relPath).toLowerCase()] !== undefined;
}

function pushName(out: SymbolAt[], name: string | undefined, line: number, suffix = '') {
  if (name) out.push({ name: `${name}${suffix}`, line });
}

export interface SymbolAt {
  /** 'name()' for functions */
  name: string;
  /** 1-based */
  line: number;
}

/** Exported / top-level symbol names of a source file ('name()' for functions). */
export function extractSymbols(relPath: string, content: string): string[] {
  return [...new Set(findSymbols(relPath, content).map((s) => s.name))];
}

/** The same symbols with their line numbers (also the chunk boundaries of search by meaning). */
export function findSymbols(relPath: string, content: string): SymbolAt[] {
  const lang = LANG_BY_EXT[path.extname(relPath).toLowerCase()];
  if (!lang) return [];
  const out: SymbolAt[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    switch (lang) {
      case 'js': {
        m =
          /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(function\*?|class|interface|type|enum|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/.exec(
            line
          );
        if (m) {
          pushName(out, m[2], i + 1, m[1].startsWith('function') ? '()' : '');
          break;
        }
        m = /^export\s+(?:type\s+)?\{([^}]*)\}/.exec(line);
        if (m) {
          for (const part of m[1].split(',')) {
            const name = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (name && /^[A-Za-z_$][\w$]*$/.test(name)) pushName(out, name, i + 1);
          }
          break;
        }
        m = /^export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(line);
        if (m) pushName(out, m[1], i + 1);
        break;
      }
      case 'py':
        m = /^(?:async\s+)?def\s+([A-Za-z]\w*)/.exec(line);
        if (m) pushName(out, m[1], i + 1, '()');
        else if ((m = /^class\s+([A-Za-z]\w*)/.exec(line))) pushName(out, m[1], i + 1);
        break;
      case 'go':
        m = /^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/.exec(line);
        if (m) pushName(out, m[1], i + 1, '()');
        else if ((m = /^type\s+([A-Z]\w*)/.exec(line))) pushName(out, m[1], i + 1);
        break;
      case 'rust':
        m = /^\s*pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const(?=\s+fn))\s+)*(fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_]\w*)/.exec(
          line
        );
        if (m) pushName(out, m[2], i + 1, m[1] === 'fn' ? '()' : '');
        break;
      case 'gd':
        m = /^class_name\s+(\w+)/.exec(line);
        if (m) pushName(out, m[1], i + 1);
        else if ((m = /^(?:static\s+)?func\s+([A-Za-z]\w*)/.exec(line))) pushName(out, m[1], i + 1, '()');
        else if ((m = /^signal\s+(\w+)/.exec(line))) pushName(out, m[1], i + 1);
        break;
      case 'cfamily':
        m =
          /^\s*(?:public|internal)\s+(?:(?:static|sealed|abstract|partial|final|open|data|readonly)\s+)*(class|interface|struct|enum|record|object)\s+([A-Za-z_]\w*)/.exec(
            line
          );
        if (m) pushName(out, m[2], i + 1);
        break;
    }
  }
  return out;
}
