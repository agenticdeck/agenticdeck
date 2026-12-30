/**
 * Runs one job chain to completion without a UI: an in-process daemon on a throwaway data folder,
 * the workspace trusted only for this run, then the audit bundle and a fixed exit code.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildAuditBundle, startDaemon, type RunningDaemon } from '@local-code/daemon';
import {
  HeadlessUsageError,
  parseChainSpec,
  parseRunChainArgs,
  type HeadlessJob,
  type HeadlessSpec,
  type RunChainArgs,
} from './headless-spec.js';

export const EXIT = {
  done: 0,
  internal: 1,
  usage: 2,
  verifyFailed: 3,
  paused: 4,
  approvalRequired: 5,
  timeout: 6,
  interrupted: 7,
} as const;

type Chain = NonNullable<ReturnType<RunningDaemon['sessions']['chains']['get']>>;
type StopCause = 'settled' | 'approval' | 'timeout' | 'interrupted';

export interface HeadlessOptions extends Omit<RunChainArgs, 'specPath'> {
  spec: HeadlessSpec;
  /** Aborting it (Ctrl+C, SIGTERM) cancels the chain and still exports the audit bundle. */
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface HeadlessResult {
  exitCode: number;
  chain: Chain;
  auditFiles: string[];
  /** Set when the temporary data folder was not removed. */
  keptHome: string | null;
}

function jobInput(job: HeadlessJob, allowAutoAll: boolean) {
  const modelField = {
    lmstudio: 'modelId',
    'claude-code': 'claudeModel',
    antigravity: 'antigravityModel',
    codex: 'codexModel',
  }[job.agent];
  return {
    id: job.id,
    title: job.title,
    prompt: job.prompt,
    dependsOn: job.dependsOn,
    backend: job.agent,
    thinkingMode: job.effort,
    approvalMode: job.approvalMode ?? (allowAutoAll ? 'auto-all' : 'auto-edit'),
    ...(job.model ? { [modelField]: job.model } : {}),
  };
}

async function requireDirectory(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat?.isDirectory()) throw new HeadlessUsageError(`Workspace folder not found: ${resolved}`);
  return fs.realpath(resolved);
}

async function writeAuditBundle(daemon: RunningDaemon, chainId: string, outDir: string): Promise<string[]> {
  const bundle = buildAuditBundle(daemon.db, { chainId });
  const dir = path.resolve(outDir);
  await fs.mkdir(dir, { recursive: true });
  const json = path.join(dir, `audit-${chainId}.json`);
  const markdown = path.join(dir, `audit-${chainId}.md`);
  await fs.writeFile(json, `${JSON.stringify(bundle, null, 2)}\n`);
  await fs.writeFile(markdown, bundle.summaryMarkdown);
  return [json, markdown];
}

/** Resolves once the chain ends or pauses, or as soon as something makes it impossible to go on. */
function superviseChain(
  daemon: RunningDaemon,
  create: () => Chain,
  options: HeadlessOptions,
  log: (line: string) => void
): Promise<{ chainId: string; cause: StopCause }> {
  const { sessions } = daemon;
  return new Promise((resolve, reject) => {
    let chainId = '';
    let finished = false;
    const seen = new Map<string, string>();
    const cleanups: Array<() => void> = [];
    const finish = (cause: StopCause) => {
      if (finished || !chainId) return;
      finished = true;
      for (const cleanup of cleanups) cleanup();
      resolve({ chainId, cause });
    };
    const check = () => {
      const chain = chainId ? sessions.chains.get(chainId) : null;
      if (!chain) return;
      for (const job of chain.jobs) {
        if (seen.get(job.id) === job.status || job.status === 'pending') continue;
        seen.set(job.id, job.status);
        log(`[${job.status}] ${job.title}`);
      }
      if (chain.status === 'done' || chain.status === 'paused' || chain.status === 'cancelled') finish('settled');
    };

    cleanups.push(
      sessions.subscribe((event) => {
        if (event.type !== 'tool_approval_required') return;
        const { approvalId, toolCall } = event.request;
        log(`Approval required for "${toolCall.name}", and nobody can give it in a headless run.`);
        // After the asker has registered the request
        setImmediate(() => {
          finish('approval');
          sessions.resolveApproval(approvalId, { approved: false, feedback: 'Headless run: nobody can approve this.' });
        });
      })
    );
    cleanups.push(sessions.chains.subscribe(() => check()));

    try {
      chainId = create().id;
    } catch (err) {
      for (const cleanup of cleanups) cleanup();
      reject(new HeadlessUsageError(err instanceof Error ? err.message : String(err)));
      return;
    }

    const timer = setTimeout(() => finish('timeout'), options.timeoutMin * 60_000);
    cleanups.push(() => clearTimeout(timer));
    const onAbort = () => finish('interrupted');
    options.signal?.addEventListener('abort', onAbort);
    cleanups.push(() => options.signal?.removeEventListener('abort', onAbort));
    if (options.signal?.aborted) finish('interrupted');
    check();
  });
}

/** Cancels what is still running and waits for its turns to end, so the audit log is complete. */
async function stopChain(daemon: RunningDaemon, chainId: string): Promise<void> {
  const { chains } = daemon.sessions;
  const chain = chains.get(chainId);
  if (!chain) return;
  if (chain.status !== 'done' && chain.status !== 'paused' && chain.status !== 'cancelled') chains.cancel(chainId);
  const deadline = Date.now() + 10_000;
  const busy = () => chain.jobs.some((j) => j.sessionId && daemon.sessions.isRunning(j.sessionId));
  while (busy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  await chains.idle();
}

function exitCodeFor(chain: Chain, cause: StopCause): number {
  if (cause === 'approval') return EXIT.approvalRequired;
  if (cause === 'timeout') return EXIT.timeout;
  if (cause === 'interrupted') return EXIT.interrupted;
  if (chain.status === 'done') return EXIT.done;
  if (chain.status === 'cancelled') return EXIT.interrupted;
  return chain.pauseReason === 'verify_failed' ? EXIT.verifyFailed : EXIT.paused;
}

export async function runHeadlessChain(options: HeadlessOptions): Promise<HeadlessResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const { spec } = options;
  const workspaceDir = await requireDirectory(options.workspaceDir);
  const autoAll = spec.jobs.find((job) => job.approvalMode === 'auto-all');
  if (autoAll && !options.allowAutoAll) {
    throw new HeadlessUsageError(`Job "${autoAll.id}" asks for auto-all: pass --allow-auto-all to permit it.`);
  }

  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-headless-'));
  const previousHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = home;
  let daemon: RunningDaemon | null = null;
  let workspaceId: string | null = null;
  let keptHome: string | null = options.keepHome ? home : null;
  try {
    daemon = await startDaemon({ port: 0, host: '127.0.0.1', localAuthFilePath: false, githubLogin: false });
    const { db, sessions } = daemon;
    // A fresh data folder defaults to the built-in engine, which has no model here
    if (process.env.LOCAL_CODE_LM_STUDIO_URL) db.updateSettings({ localProvider: 'lmstudio' });
    if (options.sandbox !== 'off') {
      const available = await sessions.detectSandboxes();
      if (!available[options.sandbox].available) {
        throw new HeadlessUsageError(`The ${options.sandbox} sandbox is not available on this machine.`);
      }
    }
    const workspace = db.createOrOpenWorkspace(workspaceDir);
    workspaceId = workspace.id;
    db.updateWorkspaceSecurity(workspace.id, {
      trusted: true,
      allowAutonomousAutoAll: options.allowAutoAll,
      sandboxMode: options.sandbox,
      sandboxAllowNetwork: options.sandboxNetwork,
    });
    if (options.push) db.updateWorkspaceGitSync(workspace.id, { autoPush: true });
    else if (spec.allowParallel) log('Note: without --push, parallel jobs run one at a time.');

    const running = daemon;
    const { chainId, cause } = await superviseChain(
      running,
      () =>
        running.sessions.chains.create({
          workspaceId: workspace.id,
          title: spec.name,
          autoResume: false,
          allowAgentFallback: false,
          allowParallel: spec.allowParallel,
          maxParallel: spec.maxParallel,
          verifyCommand: spec.verifyCommand,
          maxVerifyRetries: spec.maxVerifyRetries,
          jobs: spec.jobs.map((job) => jobInput(job, options.allowAutoAll)),
        }),
      options,
      log
    );
    // Read the outcome before cancelling: cancelling rewrites job statuses
    const settled = sessions.chains.get(chainId)!;
    await stopChain(daemon, chainId);
    const chain = cause === 'settled' ? settled : sessions.chains.get(chainId)!;
    const exitCode = exitCodeFor(chain, cause);
    const auditFiles = options.auditOut ? await writeAuditBundle(daemon, chainId, options.auditOut) : [];

    // Unmerged work of a parallel job lives in the data folder: don't delete it
    const worktrees = await fs.readdir(path.join(home, 'worktrees'), { recursive: true }).catch(() => []);
    if (exitCode !== EXIT.done && worktrees.some((entry) => path.basename(entry) === '.git')) keptHome = home;

    log('');
    log(`Chain "${chain.title}": ${chain.status}${chain.pauseReason ? ` (${chain.pauseReason})` : ''}`);
    if (chain.pauseMessage) log(chain.pauseMessage);
    for (const job of chain.jobs) {
      log(`  ${job.status.padEnd(9)} ${job.title}${job.commitSha ? ` @ ${job.commitSha.slice(0, 10)}` : ''}`);
    }
    log(auditFiles.length ? `Audit bundle: ${auditFiles.join(', ')}` : 'Audit bundle: not exported (no --audit-out).');
    if (keptHome) log(`Data folder kept: ${keptHome}`);
    log(`Exit code: ${exitCode}`);
    return { exitCode, chain, auditFiles, keptHome };
  } finally {
    try {
      // Trust lasts only for this invocation, also in a data folder that is kept
      if (daemon && workspaceId) {
        daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: false, allowAutonomousAutoAll: false });
      }
      await daemon?.close();
    } finally {
      if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = previousHome;
      if (!keptHome) await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

/** `local_code run-chain …`: returns the process exit code. */
export async function runChainCommand(argv: string[], signal?: AbortSignal): Promise<number> {
  try {
    const { specPath, ...args } = parseRunChainArgs(argv);
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(specPath, 'utf8'));
    } catch (err) {
      throw new HeadlessUsageError(`Cannot read the spec ${specPath}: ${(err as Error).message}`);
    }
    return (await runHeadlessChain({ ...args, spec: parseChainSpec(raw), signal })).exitCode;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return err instanceof HeadlessUsageError ? EXIT.usage : EXIT.internal;
  }
}
