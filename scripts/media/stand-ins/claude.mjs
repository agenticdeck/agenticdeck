/** Stand-in for the `claude` CLI: speaks stream-json as `claude -p` does, driven by the scene's script. */
import crypto from 'node:crypto';
import readline from 'node:readline';
import { claimTurn, fallbackTurn, newId, performStep, planItems, scriptPaths, sleep, stepKind, streamChunks, turnUsage } from './script.mjs';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

if (args.includes('--version')) {
  console.log('2.1.300 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }));
  process.exit(0);
}
if (args[0] === 'mcp') {
  console.log('No MCP servers configured.');
  process.exit(0);
}
if (!args.includes('-p')) {
  console.error(`claude stand-in: unsupported arguments: ${args.join(' ')}`);
  process.exit(2);
}

const cwd = process.cwd();
const sessionId = flag('--resume') ?? crypto.randomUUID();
const canAsk = flag('--permission-prompt-tool') === 'stdio';
const lines = flag('--input-format') === 'stream-json' ? readline.createInterface({ input: process.stdin }) : null;
const pending = new Map();
let gotPrompt;
const firstPrompt = new Promise((r) => (gotPrompt = r));

lines?.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') gotPrompt(msg.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
  else if (msg.type === 'control_response') pending.get(msg.response.request_id)?.(msg.response.response);
});

const prompt = lines ? await firstPrompt : args[args.indexOf('-p') + 1];
const turn = claimTurn('claude', prompt, scriptPaths()) ?? fallbackTurn('Claude');
const usage = turnUsage(turn);
const stream = (event) => emit({ type: 'stream_event', session_id: sessionId, event });
const assistant = (block) => emit({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [block] } });

async function streamBlock(start, text, toDelta) {
  stream({ type: 'message_start', message: { usage: { output_tokens: 1 } } });
  stream({ type: 'content_block_start', index: 0, content_block: start });
  await streamChunks(text, turn.speed, (part) => stream({ type: 'content_block_delta', index: 0, delta: toDelta(part) }));
  stream({ type: 'content_block_stop', index: 0 });
  stream({ type: 'message_delta', usage: { output_tokens: Math.ceil(text.length / 3.6) } });
  stream({ type: 'message_stop' });
}

/** Paths stay relative (the real CLI sends full ones), so the tool cards don't show the temp folder. */
const toolFor = (step) => {
  switch (stepKind(step)) {
    case 'plan':
      return ['TodoWrite', { todos: planItems(step).map((p) => ({ content: p.title, status: p.status, activeForm: p.title })) }];
    case 'read':
      return ['Read', { file_path: step.read }];
    case 'write':
      return ['Write', { file_path: step.write, content: step.content }];
    case 'edit':
      return ['Edit', { file_path: step.edit, old_string: step.find, new_string: step.replace }];
    default:
      return ['Bash', { command: step.run, description: step.description ?? step.run }];
  }
};

async function askPermission(name, input, toolUseId) {
  const requestId = newId('req');
  const answer = new Promise((r) => pending.set(requestId, r));
  emit({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: toolUseId } });
  return answer;
}

async function runTool(step) {
  const [name, input] = toolFor(step);
  const id = newId('toolu');
  await streamBlock({ type: 'tool_use', id, name, input: {} }, JSON.stringify(input), (partial_json) => ({ type: 'input_json_delta', partial_json }));
  assistant({ type: 'tool_use', id, name, input });
  const answer = step.ask && canAsk ? await askPermission(name, input, id) : { behavior: 'allow' };
  await sleep((step.takes ?? 250) / turn.speed);
  const result =
    answer.behavior !== 'allow'
      ? { output: answer.message ?? 'Permission denied.', isError: true }
      : name === 'TodoWrite'
        ? { output: 'Todos have been modified successfully.' }
        : performStep(step, cwd);
  emit({
    type: 'user',
    session_id: sessionId,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result.output, is_error: Boolean(result.isError) }] },
  });
}

emit({ type: 'system', subtype: 'init', session_id: sessionId, cwd, model: flag('--model') ?? 'sonnet', tools: [] });
if (turn.limits) {
  const window = (used, hours) => ({ utilization: used, resetsAt: Math.floor(Date.now() / 1000 + hours * 3600), status: 'allowed' });
  emit({ type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { unifiedWindows: { five_hour: window(turn.limits[0], 3.4), seven_day: window(turn.limits[1], 96) } } });
}
await sleep(500 / turn.speed);

let reply = '';
for (const step of turn.steps) {
  const kind = stepKind(step);
  if (kind === 'wait') await sleep(step.wait);
  else if (kind === 'think') {
    await streamBlock({ type: 'thinking', thinking: '' }, step.think, (thinking) => ({ type: 'thinking_delta', thinking }));
    assistant({ type: 'thinking', thinking: step.think });
  } else if (kind === 'say') {
    reply = step.say;
    await streamBlock({ type: 'text', text: '' }, step.say, (text) => ({ type: 'text_delta', text }));
    assistant({ type: 'text', text: step.say });
  } else await runTool(step);
}

emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: sessionId,
  result: reply,
  total_cost_usd: turn.cost === null ? undefined : (turn.cost ?? 0.04),
  usage: { input_tokens: usage.input - usage.cached, cache_read_input_tokens: usage.cached, cache_creation_input_tokens: 0, output_tokens: usage.output },
});
lines?.close();
process.stdin.destroy();
