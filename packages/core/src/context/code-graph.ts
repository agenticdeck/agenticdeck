import path from 'node:path';
import { importLang, type ImportRef, type PackageInfo } from './imports.js';
import { scanWorkspace, type WorkspaceScan } from './workspace-scan.js';

/**
 * File-to-file import graph of a folder (TS/JS, Python, GDScript), built locally from the shared
 * workspace scan: no model, no dependency. Only imports that resolve to a workspace file become
 * edges, so they are exact. `code-impact.ts` answers what depends on a file.
 */

export interface CodeGraph {
  /** Imported file -> importing file -> names it imports (`*` = the whole module). */
  importers: Map<string, Map<string, string[]>>;
}

const JS_EXTS = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
/** TypeScript sources a compiled extension can stand for. */
const TS_FOR_JS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};
const BUILD_DIRS = /^(?:dist|build|lib|out)\//;

/** `dir` + `rel`, normalised; null when it leaves the workspace. */
function join(dir: string, rel: string): string | null {
  const p = path.posix.join(dir, rel).replace(/\/$/, '');
  return p === '..' || p.startsWith('../') || p.startsWith('/') ? null : p === '.' ? '' : p;
}

function parents(file: string): string[] {
  const out: string[] = [];
  for (let d = path.posix.dirname(file); ; d = path.posix.dirname(d)) {
    out.push(d === '.' ? '' : d);
    if (d === '.') return out;
  }
}

class Resolver {
  private readonly packages = new Map<string, { dir: string; info: PackageInfo }>();
  /** GDScript class name -> scripts declaring it (one per Godot project). */
  private readonly classes = new Map<string, string[]>();

  constructor(private readonly files: WorkspaceScan['files']) {
    const depth = (p: string) => p.split('/').length;
    const manifests = [...files].filter(([, f]) => f.pkg).sort((a, b) => depth(a[0]) - depth(b[0]));
    for (const [file, { pkg }] of manifests) {
      if (!this.packages.has(pkg!.name)) this.packages.set(pkg!.name, { dir: parents(file)[0], info: pkg! });
    }
    for (const [file, { imports }] of files) {
      if (!imports?.className) continue;
      this.classes.set(imports.className, [...(this.classes.get(imports.className) ?? []), file]);
    }
  }

  /** Files `ref` points to, with the names taken from each. */
  resolve(from: string, ref: ImportRef): Array<{ file: string; names: string[] }> {
    if (ref.kind === 'module' || ref.kind === 'from') return this.python(from, ref);
    const file =
      ref.kind === 'class'
        ? this.godotClass(from, ref.spec)
        : importLang(from) === 'gd'
          ? this.godotPath(from, ref.spec)
          : this.js(from, ref.spec);
    return file ? [{ file, names: ref.names }] : [];
  }

  private firstFile(candidates: Array<string | null>): string | null {
    return candidates.find((c): c is string => c !== null && this.files.has(c)) ?? null;
  }

  private js(from: string, rawSpec: string): string | null {
    const spec = rawSpec.replace(/\?.*$/, ''); // Vite's `?raw`, `?worker`…
    const preferTs = /\.[mc]?tsx?$/.test(from);
    if (/^\.\.?(?:\/|$)/.test(spec)) return this.jsFile(join(parents(from)[0], spec), preferTs);
    const m = /^(@[^/]+\/[^/]+|[^@./][^/]*)(?:\/(.+))?$/.exec(spec);
    const pkg = m && this.packages.get(m[1]);
    return pkg ? this.packageFile(pkg.dir, pkg.info, m[2]) : null;
  }

  private jsFile(p: string | null, preferTs: boolean): string | null {
    if (p === null) return null;
    const ext = path.posix.extname(p);
    const asTs = (TS_FOR_JS[ext] ?? []).map((e) => p.slice(0, -ext.length) + e);
    const index = JS_EXTS.map((e) => (p ? `${p}/index${e}` : `index${e}`));
    return this.firstFile([...(preferTs ? [...asTs, p] : [p, ...asTs]), ...JS_EXTS.map((e) => p + e), ...index]);
  }

  /** An entry of a workspace package; build output isn't listed, so it maps back to its source. */
  private packageFile(dir: string, info: PackageInfo, sub?: string): string | null {
    const wanted = sub ? `./${sub}` : '.';
    const targets: string[] = [];
    for (const { key, targets: list } of info.entries) {
      if (key === wanted) targets.push(...list);
      const star = key.indexOf('*');
      if (star < 0 || !wanted.startsWith(key.slice(0, star)) || !wanted.endsWith(key.slice(star + 1))) continue;
      const matched = wanted.slice(star, wanted.length - (key.length - star - 1));
      targets.push(...list.map((t) => t.replaceAll('*', matched)));
    }
    targets.push(...(sub ? [sub, `src/${sub}`] : ['src/index', 'index']));
    for (const target of targets) {
      const rel = path.posix.normalize(target).replace(/\.d\.([mc]?)ts$/, '.$1js');
      const sources = BUILD_DIRS.test(rel) ? [rel.replace(BUILD_DIRS, 'src/'), rel.replace(BUILD_DIRS, '')] : [];
      for (const p of [rel, ...sources]) {
        const file = this.jsFile(join(dir, p), true);
        if (file) return file;
      }
    }
    return null;
  }

  private pyModule(base: string | null): string | null {
    if (base === null) return null;
    return this.firstFile([`${base}.py`, `${base}/__init__.py`, `${base}.pyi`, `${base}/__init__.pyi`]);
  }

  private python(from: string, ref: ImportRef): Array<{ file: string; names: string[] }> {
    const dots = /^\.*/.exec(ref.spec)![0].length;
    const rel = ref.spec.slice(dots).replaceAll('.', '/');
    const dirs = parents(from);
    // A folder with __init__.py is a package: it isn't where absolute imports start
    const roots =
      dots > 0
        ? dirs.slice(dots - 1, dots)
        : [...dirs.filter((d) => !this.files.has(d ? `${d}/__init__.py` : '__init__.py')), 'src'];
    for (const root of roots) {
      const base = join(root, rel);
      if (base === null) continue;
      const module = this.pyModule(base);
      if (ref.kind === 'module') {
        if (module) return [{ file: module, names: ref.names }];
        continue;
      }
      // `from pkg import name`: a submodule, or something the module itself defines
      const out: Array<{ file: string; names: string[] }> = [];
      const own: string[] = [];
      const isPackage = !module || /\/?__init__\.pyi?$/.test(module);
      for (const name of ref.names) {
        const submodule = isPackage && name !== '*' ? this.pyModule(join(base, name)) : null;
        if (submodule) out.push({ file: submodule, names: ['*'] });
        else own.push(name);
      }
      if (module && own.length > 0) out.push({ file: module, names: own });
      if (out.length > 0) return out;
    }
    return [];
  }

  /** The folder `res://` stands for: the closest one with a `project.godot`, else the workspace. */
  private godotRoot(from: string): string {
    return parents(from).find((d) => this.files.has(d ? `${d}/project.godot` : 'project.godot')) ?? '';
  }

  private godotPath(from: string, spec: string): string | null {
    const inProject = spec.startsWith('res://');
    if (!inProject && spec.includes('://')) return null; // user://, uid://
    return this.firstFile([inProject ? join(this.godotRoot(from), spec.slice(6)) : join(parents(from)[0], spec)]);
  }

  private godotClass(from: string, name: string): string | null {
    const project = this.godotRoot(from);
    return this.classes.get(name)?.find((file) => this.godotRoot(file) === project) ?? null;
  }
}

const graphs = new WeakMap<WorkspaceScan, CodeGraph>();

/** The graph of a scan. Re-resolved as a whole when any file changed: a new file can win a lookup. */
export function codeGraphOf(scan: WorkspaceScan): CodeGraph {
  const known = graphs.get(scan);
  if (known) return known;
  const resolver = new Resolver(scan.files);
  const importers: CodeGraph['importers'] = new Map();
  for (const [from, { imports }] of scan.files) {
    for (const ref of imports?.refs ?? []) {
      for (const { file, names } of resolver.resolve(from, ref)) {
        if (file === from) continue;
        const byFile = importers.get(file) ?? new Map<string, string[]>();
        importers.set(file, byFile);
        byFile.set(from, [...new Set([...(byFile.get(from) ?? []), ...names])]);
      }
    }
  }
  const graph = { importers };
  graphs.set(scan, graph);
  return graph;
}

/** The import graph of a folder; only changed files are read again. */
export async function getCodeGraph(workspacePath: string): Promise<CodeGraph> {
  return codeGraphOf((await scanWorkspace(workspacePath)).scan);
}
