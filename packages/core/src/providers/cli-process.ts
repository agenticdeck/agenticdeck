import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { stderrTail } from '../agent/turn-failure.js';
import type { TurnFailureDetails } from '../types/index.js';

/** Output kept for error reports. */
const KEEP_CHARS = 64_000;
/** A background process started by the agent can hold the output pipes open after the agent itself exited. */
const CLOSE_GRACE_MS = 3000;
/** How long a stopped process gets to go away before the turn ends without it. */
const ABORT_GRACE_MS = 5000;

export interface CliProcessOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Written to stdin; null leaves stdin closed. */
  stdin?: string | null;
  keepStdinOpen?: boolean;
  signal?: AbortSignal;
  /** One parsed JSON line of stdout. */
  onJson: (event: Record<string, unknown>, child: ChildProcess) => void;
}

export interface CliProcessResult {
  exitCode: number | null;
  exitSignal: string | null;
  aborted: boolean;
  stderr: string;
  /** Stdout lines that weren't JSON (some CLIs print their errors there). */
  plainOutput: string;
  /** Lines that looked like JSON but couldn't be parsed. */
  malformedLines: number;
  /** First error thrown while handling the output (the process itself kept going). */
  handlerError: Error | null;
}

/**
 * Runs an agent CLI that streams JSON lines, for every CLI runner. Rejects only when the
 * process can't be started; it always settles once the process ends or `signal` fires.
 */
export function runCliProcess(options: CliProcessOptions): Promise<CliProcessResult> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    const useStdin = typeof options.stdin === 'string';
    const child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const result: CliProcessResult = {
      exitCode: null,
      exitSignal: null,
      aborted: false,
      stderr: '',
      plainOutput: '',
      malformedLines: 0,
      handlerError: null,
    };
    let settled = false;
    let lineBuf = '';
    const timers: NodeJS.Timeout[] = [];

    const onLine = (raw: string) => {
      const line = raw.trim();
      if (!line) return;
      if (!line.startsWith('{')) {
        result.plainOutput = `${result.plainOutput}${line}\n`.slice(-KEEP_CHARS);
        return;
      }
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        result.malformedLines++;
        return;
      }
      try {
        options.onJson(event, child);
      } catch (err) {
        result.handlerError ??= err instanceof Error ? err : new Error(String(err));
      }
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      for (const t of timers) clearTimeout(t);
      if (error) return reject(error);
      if (lineBuf.trim() && !result.aborted) onLine(lineBuf);
      resolve(result);
    };

    const onAbort = () => {
      result.aborted = true;
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // Already gone, or it can't be killed: the timer below still ends the turn
      }
      timers.push(
        setTimeout(() => {
          child.kill('SIGKILL');
          finish();
        }, ABORT_GRACE_MS)
      );
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return; // still drained, so a background process never blocks on a full pipe
      lineBuf += chunk;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) onLine(line);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (!settled) result.stderr = (result.stderr + chunk).slice(-KEEP_CHARS);
    });
    child.stdin?.on('error', () => {
      // The process exited before reading its input; the exit code reports it
    });

    child.on('error', (err) => {
      // Without a pid it never started; later errors (a failed kill) are followed by `exit`
      if (child.pid === undefined) finish(err);
    });
    child.on('exit', (code, exitSignal) => {
      result.exitCode = code;
      result.exitSignal = exitSignal;
      timers.push(setTimeout(() => finish(), CLOSE_GRACE_MS));
    });
    child.on('close', () => finish());

    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    if (useStdin && child.stdin) {
      if (options.keepStdinOpen) child.stdin.write(options.stdin as string, 'utf8');
      else child.stdin.end(options.stdin as string, 'utf8');
    }
  });
}

export interface CliTurnFailure {
  error: string;
  details: TurnFailureDetails;
}

/** The error for a CLI that couldn't be started. */
export function cliSpawnFailure(name: string, err: unknown, cwd: string): CliTurnFailure {
  // Node reports a missing working folder as if the program itself were missing
  const cause = fs.existsSync(cwd)
    ? err instanceof Error
      ? err.message
      : String(err)
    : `the folder ${cwd} doesn't exist.`;
  return { error: `Could not start ${name}: ${cause}`, details: { reason: 'spawn' } };
}

/**
 * Why a CLI turn that wasn't stopped by the user counts as failed, or null when it ended properly:
 * it replied, and either the CLI reported the end of the turn or the reply was the last thing it did.
 */
export function cliTurnFailure(
  name: string,
  result: CliProcessResult,
  turn: {
    /** The CLI reported a successful end of the turn. */
    ended: boolean;
    /** At least one complete reply text. */
    replied: boolean;
    /** The last complete step was a reply, not a tool call. */
    lastWasReply: boolean;
    /** The error the CLI itself reported as the turn's result. */
    agentError?: string | null;
    /** A likelier cause than stderr. */
    cause?: string | null;
  }
): CliTurnFailure | null {
  const details = (reason: TurnFailureDetails['reason']): TurnFailureDetails => ({
    reason,
    exitCode: result.exitCode,
    signal: result.exitSignal ?? undefined,
    stderr: stderrTail(result.stderr) ?? stderrTail(result.plainOutput),
  });
  const cause = turn.cause?.trim() || likelyCause(result.stderr) || likelyCause(result.plainOutput);

  if (result.handlerError) {
    return {
      error: `AgenticDeck could not process the output of ${name}: ${result.handlerError.message}`,
      details: details('internal'),
    };
  }
  if (turn.agentError) return { error: turn.agentError, details: details('agent_error') };
  if (turn.ended && turn.replied) return null;
  if (result.exitCode !== 0) {
    const how = result.exitSignal ? `was ended by ${result.exitSignal}` : `exited with code ${result.exitCode}`;
    return {
      error: `${name} ${how}${turn.replied ? ' before finishing its reply' : ''}: ${cause || 'Unknown error'}`,
      details: details('exit_code'),
    };
  }
  if (turn.replied && turn.lastWasReply) return null;
  if (result.malformedLines > 0) {
    return {
      error: `${name} sent output that AgenticDeck could not read, and no complete reply${cause ? `: ${cause}` : '.'}`,
      details: details('malformed_output'),
    };
  }
  return turn.replied
    ? { error: `${name} stopped before finishing the turn${cause ? `: ${cause}` : '.'}`, details: details('incomplete') }
    : { error: `${name} finished without a reply${cause ? `: ${cause}` : '.'}`, details: details('no_reply') };
}

/** The end of an output worth quoting in one message: warnings only when there is nothing else. */
function likelyCause(output: string): string {
  const lines = (stderrTail(output) ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const relevant = lines.filter((l) => !/^warning:/i.test(l));
  return (relevant.length > 0 ? relevant : lines).join(' ').slice(-600);
}
