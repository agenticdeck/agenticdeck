import fs from 'node:fs';
import path from 'node:path';
import { getLocalCodeHome } from '../config/paths.js';

export interface FlatpakShimOptions {
  /** Override platform detection (for tests). */
  platform?: NodeJS.Platform;
  /** Override directory where the `flatpak` shim script is written (for tests). */
  shimDir?: string;
  /** Override path to the real `flatpak` executable (for tests). */
  realFlatpakPath?: string | null;
  /** Environment whose PATH is inspected when resolving the real `flatpak` binary. */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_FLATPAK_LOCATIONS = ['/usr/bin/flatpak', '/bin/flatpak', '/usr/local/bin/flatpak'];

let cachedShimKey: string | null = null;
let cachedShimDir: string | null = null;

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Single-quote a string for safe embedding in a POSIX `/bin/sh` script. */
function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Finds the real `flatpak` executable on Linux, skipping `excludeDir` so the shim
 * never resolves to itself.
 */
export function findRealFlatpak(env?: NodeJS.ProcessEnv, excludeDir?: string): string | null {
  const excluded = excludeDir ? path.resolve(excludeDir) : null;
  const pathEnv = env?.PATH ?? process.env.PATH ?? '';
  for (const rawDir of pathEnv.split(path.delimiter)) {
    if (!rawDir) continue;
    const resolvedDir = path.resolve(rawDir);
    if (excluded && resolvedDir === excluded) continue;
    const candidate = path.join(resolvedDir, 'flatpak');
    if (isExecutableFile(candidate)) return candidate;
  }
  for (const fallback of DEFAULT_FLATPAK_LOCATIONS) {
    if (excluded && path.resolve(path.dirname(fallback)) === excluded) continue;
    if (isExecutableFile(fallback)) return fallback;
  }
  return null;
}

/**
 * Builds the POSIX `/bin/sh` shim script for `flatpak`.
 *
 * For `flatpak [global-opts...] run ...`:
 * - Injects `--die-with-parent` right after `run` (unless already present or `--help`/`-h`).
 * - Runs the real `flatpak` as a direct child (without `exec`) so the shim process stays
 *   inside the caller's cgroup/systemd scope even after `flatpak run` moves `bwrap` into
 *   `app-flatpak-*.scope`. When `timeout` or AgenticDeck's scope cleanup kills the shim,
 *   `bwrap`'s `--die-with-parent` (`PR_SET_PDEATHSIG`) immediately kills the sandbox.
 *
 * For all other subcommands (`ps`, `list`, `info`, `kill`, etc.), `exec`s the real `flatpak`
 * untouched.
 */
export function buildFlatpakShimScript(realFlatpakPath: string): string {
  const quotedBin = shSingleQuote(realFlatpakPath);
  return `#!/bin/sh
# AgenticDeck flatpak shim: keeps Flatpak sandboxes bound to the turn/process lifetime.
REAL_FLATPAK=${quotedBin}

run_pos=0
idx=0
expect_global_val=0
for arg in "$@"; do
  idx=$((idx + 1))
  if [ "$expect_global_val" -eq 1 ]; then
    expect_global_val=0
    continue
  fi
  case "$arg" in
    run)
      run_pos=$idx
      break
      ;;
    --installation)
      expect_global_val=1
      ;;
    -*)
      ;;
    *)
      break
      ;;
  esac
done

if [ "$run_pos" -eq 0 ]; then
  exec "$REAL_FLATPAK" "$@"
fi

# Check whether --die-with-parent, -p, or --help/-h is already in the run options.
skip_inject=0
i=0
for arg in "$@"; do
  i=$((i + 1))
  if [ "$i" -le "$run_pos" ]; then
    continue
  fi
  case "$arg" in
    --die-with-parent|-p|--help|-h)
      skip_inject=1
      break
      ;;
    --)
      break
      ;;
    -*)
      ;;
    *)
      break
      ;;
  esac
done

if [ "$skip_inject" -eq 0 ]; then
  i=0
  n=$#
  while [ "$i" -lt "$n" ]; do
    arg=$1
    shift
    set -- "$@" "$arg"
    i=$((i + 1))
    if [ "$i" -eq "$run_pos" ]; then
      set -- "$@" --die-with-parent
    fi
  done
fi

# Do not exec: keeping this shell inside the caller's systemd scope ensures scope cleanup
# kills the parent of bwrap, triggering --die-with-parent inside the Flatpak sandbox.
"$REAL_FLATPAK" "$@"
exit $?
`;
}

/**
 * Ensures the Linux `flatpak` shim exists on disk and returns its directory,
 * or `null` on non-Linux platforms or when `flatpak` is not installed.
 */
export function ensureFlatpakShimDir(options: FlatpakShimOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return null;

  const shimDir = path.resolve(options.shimDir ?? path.join(getLocalCodeHome(), 'shims'));
  const realFlatpak =
    options.realFlatpakPath !== undefined ? options.realFlatpakPath : findRealFlatpak(options.env, shimDir);
  if (!realFlatpak) return null;

  const shimPath = path.join(shimDir, 'flatpak');
  const cacheKey = `${shimDir}\0${realFlatpak}`;
  if (cachedShimKey === cacheKey && cachedShimDir === shimDir && isExecutableFile(shimPath)) {
    return shimDir;
  }

  try {
    const content = buildFlatpakShimScript(realFlatpak);
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 });
    let needsWrite = true;
    try {
      const existing = fs.readFileSync(shimPath, 'utf8');
      if (existing === content && isExecutableFile(shimPath)) {
        needsWrite = false;
      }
    } catch {
      // File missing or unreadable; write it below.
    }
    if (needsWrite) {
      const tmpPath = `${shimPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, content, { mode: 0o755 });
      fs.chmodSync(tmpPath, 0o755);
      fs.renameSync(tmpPath, shimPath);
    }
    cachedShimKey = cacheKey;
    cachedShimDir = shimDir;
    return shimDir;
  } catch {
    return null;
  }
}

/**
 * Returns a copy of `env` with the Linux `flatpak` shim directory prepended to `PATH`
 * when Flatpak is installed, or returns `env` unchanged otherwise.
 */
export function withFlatpakShimEnv(
  env: NodeJS.ProcessEnv | undefined,
  options: Omit<FlatpakShimOptions, 'env'> = {}
): NodeJS.ProcessEnv | undefined {
  const shimDir = ensureFlatpakShimDir({ ...options, env });
  if (!shimDir) return env;

  const baseEnv = env ?? process.env;
  const currentPath = baseEnv.PATH ?? '';
  const parts = currentPath ? currentPath.split(path.delimiter) : [];
  if (parts[0] && path.resolve(parts[0]) === shimDir) {
    return env;
  }
  const filtered = parts.filter((entry) => entry && path.resolve(entry) !== shimDir);
  return {
    ...baseEnv,
    PATH: [shimDir, ...filtered].join(path.delimiter),
  };
}
