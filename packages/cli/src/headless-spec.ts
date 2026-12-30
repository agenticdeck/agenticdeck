/** The declarative chain spec and the flags of `local_code run-chain` (see docs/HEADLESS_RUNNER.md). */
import type { ApprovalMode, SandboxMode, SessionBackend, ThinkingMode } from '@local-code/core';

export interface HeadlessJob {
  id: string;
  title: string;
  prompt: string;
  dependsOn: string[];
  agent: SessionBackend;
  model?: string;
  effort?: ThinkingMode;
  approvalMode?: ApprovalMode;
}

export interface HeadlessSpec {
  name: string;
  verifyCommand?: string;
  maxVerifyRetries?: number;
  allowParallel: boolean;
  maxParallel?: number;
  /** In dependency order: a chain without parallel jobs runs them as listed. */
  jobs: HeadlessJob[];
}

export interface RunChainArgs {
  specPath: string;
  workspaceDir: string;
  sandbox: SandboxMode;
  sandboxNetwork: boolean;
  auditOut: string | null;
  allowAutoAll: boolean;
  timeoutMin: number;
  keepHome: boolean;
  push: boolean;
}

/** A mistake in the spec, the flags or the machine setup: nothing was run. */
export class HeadlessUsageError extends Error {}

export const DEFAULT_TIMEOUT_MIN = 120;
const MAX_TIMEOUT_MIN = 24 * 60 * 7;

const AGENTS: SessionBackend[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'];
const EFFORTS: ThinkingMode[] = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
const APPROVALS: ApprovalMode[] = ['ask', 'auto-edit', 'auto-all'];
const SANDBOXES: SandboxMode[] = ['off', 'bwrap', 'container'];
const CHAIN_KEYS = ['name', 'verifyCommand', 'maxVerifyRetries', 'allowParallel', 'maxParallel', 'jobs'];
const JOB_KEYS = ['id', 'title', 'prompt', 'dependsOn', 'agent', 'model', 'effort', 'approvalMode'];

function fail(message: string): never {
  throw new HeadlessUsageError(message);
}

function record(value: unknown, where: string, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} must be an object.`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown) fail(`${where} has an unknown field "${unknown}" (allowed: ${keys.join(', ')}).`);
  return value as Record<string, unknown>;
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${where} must be a non-empty string.`);
  return value.trim();
}

function oneOf<T extends string>(value: unknown, allowed: T[], where: string): T {
  if (!allowed.includes(value as T)) fail(`${where} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

function integer(value: unknown, min: number, max: number, where: string): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    fail(`${where} must be a whole number from ${min} to ${max}.`);
  }
  return value as number;
}

function parseJob(value: unknown, index: number): HeadlessJob {
  const where = `jobs[${index}]`;
  const job = record(value, where, JOB_KEYS);
  const dependsOn = job.dependsOn ?? [];
  if (!Array.isArray(dependsOn)) fail(`${where}.dependsOn must be a list of job ids.`);
  return {
    id: text(job.id, `${where}.id`),
    title: text(job.title, `${where}.title`),
    prompt: text(job.prompt, `${where}.prompt`),
    dependsOn: dependsOn.map((dep, i) => text(dep, `${where}.dependsOn[${i}]`)),
    agent: job.agent === undefined ? 'lmstudio' : oneOf(job.agent, AGENTS, `${where}.agent`),
    ...(job.model === undefined ? {} : { model: text(job.model, `${where}.model`) }),
    ...(job.effort === undefined ? {} : { effort: oneOf(job.effort, EFFORTS, `${where}.effort`) }),
    ...(job.approvalMode === undefined
      ? {}
      : { approvalMode: oneOf(job.approvalMode, APPROVALS, `${where}.approvalMode`) }),
  };
}

/** Stable topological order; rejects duplicate ids, unknown dependencies and cycles. */
function inDependencyOrder(jobs: HeadlessJob[]): HeadlessJob[] {
  const ids = new Set<string>();
  for (const job of jobs) {
    if (ids.has(job.id)) fail(`Duplicate job id "${job.id}".`);
    ids.add(job.id);
  }
  for (const job of jobs) {
    const missing = job.dependsOn.find((dep) => !ids.has(dep));
    if (missing) fail(`Job "${job.id}" depends on unknown job "${missing}".`);
  }
  const ordered: HeadlessJob[] = [];
  const placed = new Set<string>();
  while (ordered.length < jobs.length) {
    const next = jobs.find((job) => !placed.has(job.id) && job.dependsOn.every((dep) => placed.has(dep)));
    if (!next) fail('Job dependencies contain a cycle.');
    placed.add(next.id);
    ordered.push(next);
  }
  return ordered;
}

export function parseChainSpec(value: unknown): HeadlessSpec {
  const spec = record(value, 'The spec', CHAIN_KEYS);
  if (!Array.isArray(spec.jobs) || spec.jobs.length === 0) fail('jobs must be a non-empty list.');
  if (spec.allowParallel !== undefined && typeof spec.allowParallel !== 'boolean') fail('allowParallel must be true or false.');
  return {
    name: text(spec.name, 'name'),
    ...(spec.verifyCommand === undefined ? {} : { verifyCommand: text(spec.verifyCommand, 'verifyCommand') }),
    ...(spec.maxVerifyRetries === undefined
      ? {}
      : { maxVerifyRetries: integer(spec.maxVerifyRetries, 0, 2, 'maxVerifyRetries') }),
    allowParallel: spec.allowParallel === true,
    ...(spec.maxParallel === undefined ? {} : { maxParallel: integer(spec.maxParallel, 1, 6, 'maxParallel') }),
    jobs: inDependencyOrder(spec.jobs.map(parseJob)),
  };
}

/** Parses the arguments after `run-chain`. */
export function parseRunChainArgs(argv: string[]): RunChainArgs {
  const args: Omit<RunChainArgs, 'specPath'> = {
    workspaceDir: process.cwd(),
    sandbox: 'off',
    sandboxNetwork: false,
    auditOut: null,
    allowAutoAll: false,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    keepHome: false,
    push: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (!raw.startsWith('--')) {
      positional.push(raw);
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = eq < 0 ? raw : raw.slice(0, eq);
    const value = (): string => {
      const next = eq < 0 ? argv[++i] : raw.slice(eq + 1);
      if (!next || (eq < 0 && next.startsWith('--'))) fail(`${flag} needs a value.`);
      return next;
    };
    const toggle = (): true => {
      if (eq >= 0) fail(`${flag} takes no value.`);
      return true;
    };
    if (flag === '--workspace') args.workspaceDir = value();
    else if (flag === '--audit-out') args.auditOut = value();
    else if (flag === '--sandbox') args.sandbox = oneOf(value(), SANDBOXES, flag);
    else if (flag === '--sandbox-network') args.sandboxNetwork = toggle();
    else if (flag === '--allow-auto-all') args.allowAutoAll = toggle();
    else if (flag === '--keep-home') args.keepHome = toggle();
    else if (flag === '--push') args.push = toggle();
    else if (flag === '--timeout-min') {
      const minutes = Number(value());
      if (!(minutes > 0 && minutes <= MAX_TIMEOUT_MIN)) fail(`--timeout-min must be above 0 and at most ${MAX_TIMEOUT_MIN}.`);
      args.timeoutMin = minutes;
    } else if (flag !== '--portable') fail(`Unknown flag: ${flag}`);
  }
  if (positional.length !== 1) fail('Usage: local_code run-chain <spec.json> [flags]');
  return { specPath: positional[0]!, ...args };
}
