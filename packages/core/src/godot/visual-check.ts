import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getAugmentedEnv } from '../config/env.js';
import { findGodotBinary } from '../mcp/godot-setup.js';
import { findRealFlatpak } from '../process/flatpak-shim.js';
import { spawnIsolatedProcess } from '../process/process-isolation.js';
import { decodePng, encodePng, shrinkImage } from './png.js';

/**
 * "Check game visually": records about one second of a Godot project with Movie Maker
 * (`--write-movie x.png --fixed-fps --quit-after`; not `--headless`, which renders nothing)
 * and returns a few small frames plus the log. Movie mode is not real time: never derive
 * performance from a run.
 */

export const GODOT_CHECK_FPS = 30;
export const GODOT_CHECK_SECONDS = 1;
export const GODOT_CHECK_FRAMES = 6;
export const GODOT_CHECK_MAX_WIDTH = 640;
const DEFAULT_TIMEOUT_MS = 90_000;
const LOG_HEAD_CHARS = 4_000;
const LOG_TAIL_CHARS = 16_000;

export type GodotCheckErrorCode =
  | 'godot_missing'
  | 'not_a_project'
  | 'bad_scene'
  | 'no_display'
  | 'no_frames'
  | 'no_image_support'
  | 'busy'
  | 'cancelled';

export class GodotCheckError extends Error {
  constructor(
    readonly code: GodotCheckErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'GodotCheckError';
  }
}

export interface GodotFrame {
  name: string;
  /** Seconds of game time since the start of the recording */
  time: number;
  /** Base64 PNG */
  data: string;
  width: number;
  height: number;
}

export interface GodotCapture {
  frames: GodotFrame[];
  totalFrames: number;
  /** Scene that ran, as `res://…`; undefined = the project's main scene */
  scene?: string;
  log: string;
  godotPath: string;
}

export interface CaptureGodotOptions {
  projectDir: string;
  /** `res://…`, `uid://…` or a path inside the project; blank = main scene */
  scene?: string;
  /** Used when `findGodotBinary` finds nothing (the path entered in Godot MCP setup) */
  fallbackGodotPath?: string;
  /** Test hook: run this instead of the Godot binary */
  command?: { file: string; args: string[] };
  /** Test hook */
  findBinary?: () => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Where the temporary frame folder is made */
  tmpRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

export function isGodotProject(dir: string): Promise<boolean> {
  return isFile(path.join(dir, 'project.godot'));
}

/** Turns the typed scene into what `--scene` takes, refusing files outside the project or missing. */
export async function resolveGodotScene(projectDir: string, scene: string | undefined): Promise<string | undefined> {
  const typed = scene?.trim();
  if (!typed) return undefined;
  if (typed.startsWith('uid://')) return typed;
  const relative = typed.startsWith('res://')
    ? typed.slice('res://'.length)
    : path.relative(projectDir, path.resolve(projectDir, typed));
  const full = path.resolve(projectDir, relative);
  const inside = path.relative(projectDir, full);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || !/\.(tscn|scn)$/i.test(inside) || !(await isFile(full))) {
    throw new GodotCheckError('bad_scene', `Scene not found in this project: ${typed}. Enter a .tscn or .scn path such as res://main.tscn, or leave it empty.`);
  }
  return `res://${inside.split(path.sep).join('/')}`;
}

/** `count` frame numbers spread evenly from the first to the last. */
export function pickFrameIndices(total: number, count: number = GODOT_CHECK_FRAMES): number[] {
  if (total <= count) return Array.from({ length: total }, (_, i) => i);
  return Array.from({ length: count }, (_, i) => Math.round((i * (total - 1)) / (count - 1)));
}

/** Drops colours and Movie Maker's timing summary (recording speed says nothing about the game). */
export function cleanGodotLog(raw: string): string {
  const text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(
      (line) =>
        !/^(Movie Maker mode enabled|Done recording movie|\d+ frames at \d+ FPS|(CPU|GPU) render time|Encoding time|-{20,})/.test(line)
    )
    .join('\n')
    .trim();
  if (text.length <= LOG_HEAD_CHARS + LOG_TAIL_CHARS) return text;
  return `${text.slice(0, LOG_HEAD_CHARS)}\n[… ${text.length - LOG_HEAD_CHARS - LOG_TAIL_CHARS} characters left out …]\n${text.slice(-LOG_TAIL_CHARS)}`;
}

/** A Flatpak Godot has its own private /tmp, so its frames must go under the home folder. */
function tmpRootFor(godotPath: string, env: NodeJS.ProcessEnv): string {
  if (!godotPath.includes(`${path.sep}flatpak${path.sep}`)) return os.tmpdir();
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'agenticdeck');
}

const FLATPAK_EXPORT_RE = /(?:^|\/)flatpak\/exports\/bin\/([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)$/;

/**
 * Rewrites a Linux Flatpak exported launcher (`.../flatpak/exports/bin/<appId>`) to
 * `flatpak run --die-with-parent <appId> ...` so `spawnIsolatedProcess`'s Flatpak shim
 * keeps the sandbox bound to the check's lifetime on timeout or cancel.
 */
export function resolveGodotLaunchCommand(
  godotPath: string,
  godotArgs: string[],
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; hasFlatpak?: boolean } = {}
): { file: string; args: string[] } {
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    const match = FLATPAK_EXPORT_RE.exec(godotPath.split(path.sep).join('/'));
    if (match) {
      const hasFlatpak = options.hasFlatpak ?? Boolean(findRealFlatpak(options.env));
      if (hasFlatpak) {
        return {
          file: 'flatpak',
          args: ['run', '--die-with-parent', match[1], ...godotArgs],
        };
      }
    }
  }
  return { file: godotPath, args: godotArgs };
}

interface RunResult {
  output: string;
  code: number | null;
  timedOut: boolean;
  spawnError?: string;
}

async function runProcess(
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
): Promise<RunResult> {
  const isolated = await spawnIsolatedProcess(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    label: 'AgenticDeck Godot check',
    scopePrefix: 'godot',
  });
  const { child } = isolated;
  return new Promise((resolve) => {
    let head = '';
    let tail = '';
    let timedOut = false;
    let done = false;
    const collect = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (head.length < LOG_HEAD_CHARS * 2) head += text;
      else tail = (tail + text).slice(-LOG_TAIL_CHARS * 2);
    };
    const kill = () => {
      void isolated.terminateTree({ immediate: true });
    };
    const finish = (code: number | null, spawnError?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      void Promise.race([
        isolated.cleanupSurvivors({ graceMs: 500 }),
        new Promise<void>((r) => setTimeout(r, 2000).unref()),
      ]).then(() => resolve({ output: head + tail, code, timedOut, spawnError }));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', kill, { once: true });
    if (opts.signal?.aborted) kill();
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code));
  });
}

export async function captureGodotFrames(options: CaptureGodotOptions): Promise<GodotCapture> {
  const projectDir = path.resolve(options.projectDir);
  if (!(await isGodotProject(projectDir))) {
    throw new GodotCheckError('not_a_project', `No project.godot in ${projectDir}.`);
  }
  const scene = await resolveGodotScene(projectDir, options.scene);
  const env = options.env ?? getAugmentedEnv();

  let godotPath = options.command?.file ?? (await (options.findBinary ?? findGodotBinary)());
  if (!godotPath && options.fallbackGodotPath && (await isFile(options.fallbackGodotPath))) {
    godotPath = options.fallbackGodotPath;
  }
  if (!godotPath) {
    throw new GodotCheckError(
      'godot_missing',
      'Godot was not found. Install Godot 4, or enter the path to its executable in MCP servers → Godot setup (or set GODOT_PATH), then try again.'
    );
  }
  const noDisplay =
    'Godot needs a display to render and none is available here. Run AgenticDeck in a desktop session (headless mode draws nothing).';
  if ((options.platform ?? process.platform) === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new GodotCheckError('no_display', noDisplay);
  }

  const tmpRoot = options.tmpRoot ?? tmpRootFor(godotPath, env);
  await fs.mkdir(tmpRoot, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(tmpRoot, 'godot-check-'));
  try {
    const args = [
      ...(options.command?.args ?? []),
      '--path',
      projectDir,
      ...(scene ? ['--scene', scene] : []),
      '--write-movie',
      path.join(tmp, 'frame.png'),
      '--fixed-fps',
      String(GODOT_CHECK_FPS),
      '--quit-after',
      String(GODOT_CHECK_FPS * GODOT_CHECK_SECONDS),
    ];
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const launch = options.command
      ? { file: godotPath, args }
      : resolveGodotLaunchCommand(godotPath, args, { platform: options.platform, env });
    const run = await runProcess(launch.file, launch.args, { cwd: projectDir, env, timeoutMs, signal: options.signal });
    if (options.signal?.aborted) throw new GodotCheckError('cancelled', 'Visual check cancelled.');
    if (run.spawnError) {
      throw new GodotCheckError('godot_missing', `Godot could not be started (${godotPath}): ${run.spawnError}`);
    }

    // Frames are frame00000000.png, …; Movie Maker also writes frame.wav
    const files = (await fs.readdir(tmp)).filter((name) => /^frame\d+\.png$/.test(name)).sort();
    const frames: GodotFrame[] = [];
    for (const index of pickFrameIndices(files.length)) {
      try {
        const image = shrinkImage(decodePng(await fs.readFile(path.join(tmp, files[index]))), GODOT_CHECK_MAX_WIDTH);
        const time = index / GODOT_CHECK_FPS;
        frames.push({
          name: `frame-${String(frames.length + 1).padStart(2, '0')}-t${time.toFixed(2)}s.png`,
          time,
          data: encodePng(image).toString('base64'),
          width: image.width,
          height: image.height,
        });
      } catch {
        // A frame cut off by a crash or the timeout
      }
    }

    const output = cleanGodotLog(run.output);
    if (frames.length === 0) {
      if (/Unable to create DisplayServer|Display is not available/i.test(output)) {
        throw new GodotCheckError('no_display', noDisplay);
      }
      const imported = await fs.stat(path.join(projectDir, '.godot')).then(
        () => true,
        () => false
      );
      const why = run.timedOut
        ? `Godot was stopped after ${Math.round(timeoutMs / 1000)} s without writing a frame.`
        : `Godot wrote no frames (exit code ${run.code ?? 'none'}).`;
      const hint = imported ? '' : ' This project was never imported: open it once in the Godot editor.';
      const lastLines = output.split('\n').slice(-12).join('\n');
      throw new GodotCheckError('no_frames', `${why}${hint}${lastLines ? `\n\n${lastLines}` : ''}`);
    }

    const status = run.timedOut
      ? `stopped after the ${Math.round(timeoutMs / 1000)} s timeout`
      : `exit code ${run.code ?? 'none'}`;
    const log = [
      `Godot visual check: ${scene ?? 'main scene'}, ${status}, ${files.length} frames written.`,
      'Recorded in Movie Maker mode, which is not real time: no performance figures can be taken from it.',
      '',
      output || '(no output)',
    ].join('\n');
    return { frames, totalFrames: files.length, scene, log, godotPath };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function buildGodotCheckPrompt(capture: Pick<GodotCapture, 'frames' | 'scene'>, criteria?: string): string {
  const { frames } = capture;
  const wanted = criteria?.trim();
  return [
    `Check this Godot game visually (${capture.scene ? `scene ${capture.scene}` : 'main scene'}).`,
    `Attached: ${frames.length} frames from the first second of a Movie Maker recording at a fixed ${GODOT_CHECK_FPS} fps, in time order (${frames
      .map((f) => `${f.time.toFixed(2)} s`)
      .join(', ')}), scaled to ${frames[0]?.width}×${frames[0]?.height}, and godot-log.txt with the run's output. No input was sent to the game.`,
    'Report, saying which frames or log lines show it:\n- flicker\n- Z-fighting\n- broken lighting (black or blown-out surfaces, missing shadows, wrong materials)\n- animation problems\n- runtime errors and warnings',
    wanted ? `Success criteria — say for each whether it is met, not met or can't be told from these frames:\n${wanted}` : '',
    "Do not change any code or files: only report. A few frames can miss short-lived problems, so say what you can't tell. Movie mode is not real time: do not report FPS or performance, including any counter the game draws on screen.",
    'A log error about a missing class_name type can just mean the editor\'s import cache is out of date: check whether the class exists before calling it a bug.',
  ]
    .filter(Boolean)
    .join('\n\n');
}
