/** Stand-in for an OpenAI-compatible local model server. AgenticDeck runs the tools it asks for. */
import http from 'node:http';
import { claimTurn, fallbackTurn, newId, planItems, sleep, stepKind, streamChunks, turnUsage } from './script.mjs';

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((p) => p.text ?? '').join('\n'));

const toolFor = (step) => {
  switch (stepKind(step)) {
    case 'plan':
      return ['update_plan', { items: planItems(step) }];
    case 'read':
      return ['read_file', { path: step.read }];
    case 'write':
      return ['write_file', { path: step.write, content: step.content }];
    case 'edit':
      return ['edit_file', { path: step.edit, old_text: step.find, new_text: step.replace }];
    default:
      return ['run_command', { command: step.run }];
  }
};

const isTool = (step) => !['think', 'say', 'wait'].includes(stepKind(step));

/** One request per tool call, as a real agent loop makes: each round ends at a tool or at the reply. */
export function splitRounds(steps) {
  const rounds = [[]];
  steps.forEach((step, i) => {
    rounds.at(-1).push(step);
    if (isTool(step) && i < steps.length - 1) rounds.push([]);
  });
  return rounds;
}

/** A scripted pause that ends with the connection, so a long one never keeps the rig alive after its scene. */
const waitWhileOpen = (ms, res) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      res.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    res.once('close', done);
  });

/** Starts the server on a free port. `models`: [{ id, contextLength }]. */
export async function startLocalModel({ scriptFile, claimDir, models }) {
  const turns = new Map();

  async function chat(body, res, isClosed) {
    const messages = body.messages ?? [];
    const lastUser = messages.findLastIndex((m) => m.role === 'user');
    const prompt = textOf(messages[lastUser]?.content);
    const send = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-demo', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);

    // No tools = a side request (commit message, summary), never a scripted turn
    let turn = { speed: 1, steps: [{ say: 'Update the star-courier project' }] };
    let round = 0;
    if (body.tools?.length) {
      const key = `${lastUser}:${prompt}`;
      if (!turns.has(key)) turns.set(key, claimTurn('local', prompt, { scriptFile, claimDir }) ?? fallbackTurn('local model'));
      turn = turns.get(key);
      round = messages.slice(lastUser + 1).filter((m) => m.role === 'assistant').length;
    }
    const steps = splitRounds(turn.steps)[round] ?? [{ say: 'Done.' }];

    if (!body.stream) {
      const content = steps.map((s) => s.say ?? '').join('');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    await sleep(350 / turn.speed);
    let finish = 'stop';
    for (const step of steps) {
      if (isClosed()) return;
      const kind = stepKind(step);
      if (kind === 'wait') await waitWhileOpen(step.wait, res);
      else if (kind === 'think') await streamChunks(step.think, turn.speed, (t) => send({ reasoning_content: t }));
      else if (kind === 'say') await streamChunks(step.say, turn.speed, (t) => send({ content: t }));
      else {
        const [name, input] = toolFor(step);
        finish = 'tool_calls';
        send({ tool_calls: [{ index: 0, id: newId('call'), type: 'function', function: { name, arguments: '' } }] });
        await streamChunks(JSON.stringify(input), turn.speed, (t) => send({ tool_calls: [{ index: 0, function: { arguments: t } }] }));
      }
    }
    send({}, finish);
    const usage = turnUsage(turn);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output } })}\n\n`);
    res.end('data: [DONE]\n\n');
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: models.map((m) => ({ id: m.id, object: 'model', max_model_len: m.contextLength ?? 65536 })) }));
      } else if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let raw = '';
        for await (const part of req) raw += part;
        let closed = false;
        res.on('close', () => (closed = true));
        await chat(JSON.parse(raw), res, () => closed);
      } else res.writeHead(404).end();
    } catch (err) {
      console.error('local model stand-in:', err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
