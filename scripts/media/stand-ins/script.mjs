/**
 * Turn scripts shared by the stand-in agents. A scene writes the same steps for any agent:
 *   { think }  { say }  { wait: ms }
 *   { plan: ['A', 'B', 'C'], done: 1 }          first `done` items completed, the next one in progress
 *   { read: 'src/a.js' }  (a .png returns the image, as the real Read does)  { write: 'src/a.js', content }  { edit: 'src/a.js', find, replace }
 *   { run: 'npm test', output? }                runs for real unless `output` is given
 * `ask: true` on a tool step asks for approval (Claude stand-in, when the chat's mode asks).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KINDS = ['think', 'say', 'wait', 'plan', 'read', 'write', 'edit', 'run'];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const stepKind = (step) => {
  const kind = KINDS.find((k) => k in step);
  if (!kind) throw new Error(`Unknown script step: ${JSON.stringify(step).slice(0, 120)}`);
  return kind;
};

/** Checks a scene's scripts before anything starts, so a typo doesn't show up mid-recording. */
export function validateAgents(agents = {}) {
  for (const [agent, turns] of Object.entries(agents)) {
    if (!['claude', 'codex', 'local'].includes(agent)) throw new Error(`Unknown stand-in "${agent}" (use claude, codex or local).`);
    if (!Array.isArray(turns)) throw new Error(`Script of "${agent}" must be a list of turns.`);
    turns.forEach((turn, i) => {
      if (!Array.isArray(turn.steps) || turn.steps.length === 0) throw new Error(`${agent} turn ${i + 1} has no steps.`);
      turn.steps.forEach(stepKind);
      if (stepKind(turn.steps.at(-1)) !== 'say') throw new Error(`${agent} turn ${i + 1} must end with a "say" step (the reply).`);
    });
  }
}

/**
 * The next unused turn whose `match` text is in the prompt (no `match` = any prompt). Turns are claimed
 * through files, since parallel jobs run in separate processes. Null when the script has none left.
 */
export function claimTurn(agent, prompt, { scriptFile, claimDir }) {
  const { agents = {}, speed = 1 } = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
  const turns = agents[agent] ?? [];
  // Specific turns first, so a catch-all turn never takes a matched prompt
  const order = turns.map((turn, i) => ({ turn, i })).sort((a, b) => Number(!a.turn.match) - Number(!b.turn.match));
  for (const { turn, i } of order) {
    if (turn.match && !prompt.includes(turn.match)) continue;
    try {
      fs.writeFileSync(path.join(claimDir, `${agent}-${i}`), '', { flag: 'wx' });
      return { ...turn, speed: turn.speed ?? speed };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  return null;
}

export const fallbackTurn = (agent) => ({
  speed: 1,
  steps: [{ say: `The scene has no script left for this ${agent} turn.` }],
});

export const planItems = (step) =>
  step.plan.map((title, i) => ({
    id: String(i + 1),
    title,
    status: i < (step.done ?? 0) ? 'completed' : i === (step.done ?? 0) ? 'in_progress' : 'pending',
  }));

/** Splits text into model-like chunks of a few characters, never losing any. */
export const chunks = (text) => text.match(/\s*\S{1,6}/g)?.concat(text.match(/\s+$/) ?? []) ?? [];

/** Streams chunks with a slightly uneven pace, the same on every run. */
export async function streamChunks(text, speed, emit) {
  const parts = chunks(text);
  for (let i = 0; i < parts.length; i++) {
    emit(parts[i]);
    await sleep((14 + ((i * 7) % 5) * 5) / speed);
  }
}

const resolveIn = (cwd, rel) => {
  const full = path.resolve(cwd, rel);
  if (full !== cwd && !full.startsWith(`${cwd}${path.sep}`)) throw new Error(`Path leaves the workspace: ${rel}`);
  return full;
};

/** Does the step's real work in the workspace. */
export function performStep(step, cwd) {
  const kind = stepKind(step);
  if (kind === 'read') {
    const file = resolveIn(cwd, step.read);
    if (!file.endsWith('.png')) return { output: fs.readFileSync(file, 'utf8') };
    const source = { type: 'base64', media_type: 'image/png', data: fs.readFileSync(file).toString('base64') };
    return { output: [{ type: 'image', source }] };
  }
  if (kind === 'write') {
    const file = resolveIn(cwd, step.write);
    const existed = fs.existsSync(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, step.content);
    return { output: `File ${existed ? 'updated' : 'created'} successfully at: ${step.write}`, file, existed };
  }
  if (kind === 'edit') {
    const file = resolveIn(cwd, step.edit);
    const before = fs.readFileSync(file, 'utf8');
    if (!before.includes(step.find)) return { output: `Text to replace was not found in ${step.edit}`, file, isError: true, existed: true };
    fs.writeFileSync(file, before.replace(step.find, () => step.replace));
    return { output: `The file ${step.edit} has been updated.`, file, existed: true };
  }
  if (kind === 'run') {
    if (step.output !== undefined) return { output: step.output, exitCode: 0 };
    const res = spawnSync('/bin/sh', ['-c', step.run], { cwd, encoding: 'utf8', timeout: 60_000 });
    const exitCode = res.status ?? 1;
    return { output: `${res.stdout}${res.stderr}`.trim() || '(no output)', exitCode, isError: exitCode !== 0 };
  }
  return { output: '' };
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

/** Token figures that look like a real turn of this length. */
export function turnUsage(turn) {
  const text = turn.steps.map((s) => `${s.say ?? ''}${s.think ?? ''}${s.content ?? ''}${s.replace ?? ''}`).join('');
  return { input: 9200 + turn.steps.length * 2300, cached: 7600 + turn.steps.length * 1900, output: 120 + Math.ceil(text.length / 3.6) };
}

export const readStdin = async () => {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
};

export const scriptPaths = () => ({
  scriptFile: process.env.AGENTICDECK_MEDIA_SCRIPT,
  claimDir: process.env.AGENTICDECK_MEDIA_CLAIMS,
});
