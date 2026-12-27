/** Stand-in for the `codex` CLI: `codex exec --json` events (whole items, as the real one) and a session file. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { claimTurn, fallbackTurn, performStep, planItems, readStdin, scriptPaths, sleep, stepKind, turnUsage } from './script.mjs';

const args = process.argv.slice(2);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

if (args.includes('--version')) {
  console.log('codex-cli 0.180.0');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (args[0] === 'debug' && args[1] === 'models') {
  const models = JSON.parse(fs.readFileSync(scriptPaths().scriptFile, 'utf8')).codexModels ?? [];
  console.log(JSON.stringify({ models: models.map((slug) => ({ slug, display_name: slug, visibility: 'list' })) }));
  process.exit(0);
}
const exec = args.indexOf('exec');
if (exec < 0) {
  console.error(`codex stand-in: unsupported arguments: ${args.join(' ')}`);
  process.exit(2);
}

const cwd = process.cwd();
const resume = args[exec + 1] === 'resume';
// `… <thread id> -`: the prompt always comes on stdin
const threadId = resume ? args.at(-2) : crypto.randomUUID();
const prompt = await readStdin();
const turn = claimTurn('codex', prompt, scriptPaths()) ?? fallbackTurn('Codex');

function sessionFile() {
  const root = path.join(process.env.CODEX_HOME, 'sessions');
  const known = fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }).find((n) => n.endsWith(`${threadId}.jsonl`)) : null;
  if (known) return path.join(root, known);
  const now = new Date().toISOString();
  const dir = path.join(root, ...now.slice(0, 10).split('-'));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `rollout-${now.slice(0, 19).replace(/:/g, '-')}-${threadId}.jsonl`);
}

const file = sessionFile();
const record = (payload) => fs.appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload })}\n`);

/** The session file counts the whole thread, so earlier turns are added. */
function recordUsage() {
  const totals = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"token_count"')).map((l) => JSON.parse(l).payload.info.total_token_usage);
  const last = totals.at(-1) ?? { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  const now = turnUsage(turn);
  const usage = {
    input_tokens: last.input_tokens + now.input,
    cached_input_tokens: last.cached_input_tokens + now.cached,
    output_tokens: last.output_tokens + now.output,
  };
  const window = (used_percent, window_minutes, hours) => ({ used_percent, window_minutes, resets_at: Math.floor(Date.now() / 1000 + hours * 3600) });
  const [short, week] = turn.limits ?? [0.18, 0.31];
  record({ type: 'token_count', info: { total_token_usage: usage }, rate_limits: { primary: window(short * 100, 300, 3.4), secondary: window(week * 100, 10080, 96) } });
  return usage;
}

record({ type: 'task_started' });
emit({ type: 'thread.started', thread_id: threadId });
emit({ type: 'turn.started' });

let n = 0;
for (const step of turn.steps) {
  const kind = stepKind(step);
  const id = `item_${n++}`;
  const item = (type, fields) => ({ type, item: { id, ...fields } });
  if (kind === 'wait') await sleep(step.wait);
  else if (kind === 'think') {
    await sleep(600 / turn.speed);
    emit(item('item.completed', { type: 'reasoning', text: step.think }));
  } else if (kind === 'say') {
    await sleep((500 + step.say.length * 4) / turn.speed);
    emit(item('item.completed', { type: 'agent_message', text: step.say }));
  } else if (kind === 'plan') {
    emit(item('item.completed', { type: 'todo_list', items: planItems(step).map((p) => ({ text: p.title, completed: p.status === 'completed' })) }));
    await sleep(250 / turn.speed);
  } else if (kind === 'write' || kind === 'edit') {
    // Relative (the real CLI sends full paths), so the tool cards don't show the temp folder
    const target = step.write ?? step.edit;
    const fields = { type: 'file_change', changes: [{ path: target, kind: fs.existsSync(path.join(cwd, target)) ? 'update' : 'add' }] };
    emit(item('item.started', { ...fields, status: 'in_progress' }));
    await sleep((step.takes ?? 700) / turn.speed);
    const result = performStep(step, cwd);
    emit(item('item.completed', { ...fields, status: result.isError ? 'failed' : 'completed' }));
  } else {
    // Codex reads files through the shell
    const command = `/bin/bash -lc '${kind === 'read' ? `cat ${step.read}` : step.run}'`;
    emit(item('item.started', { type: 'command_execution', command, aggregated_output: '', exit_code: null, status: 'in_progress' }));
    await sleep((step.takes ?? 500) / turn.speed);
    const { output, exitCode = 0 } = performStep(step, cwd);
    emit(item('item.completed', { type: 'command_execution', command, aggregated_output: output, exit_code: exitCode, status: exitCode ? 'failed' : 'completed' }));
  }
}
emit({ type: 'turn.completed', usage: recordUsage() });
