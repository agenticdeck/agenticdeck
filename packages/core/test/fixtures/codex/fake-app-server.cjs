// Stand-in for `codex app-server`: speaks the protocol of openai/codex rust-v0.180.0 over stdio.
// Usage: node fake-app-server.cjs <scenario.cjs> <log.jsonl>
const fs = require('node:fs');
const readline = require('node:readline');

const [, , scenarioFile, logFile] = process.argv;
const scenario = require(scenarioFile);
const THREAD = '01a2a5dd-295e-7532-90fd-a884d42ed451';
const TURN = 'turn-1';
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params: { threadId: THREAD, turnId: TURN, ...params } });
const waiting = new Map();
let nextId = 100;

const api = {
  THREAD,
  TURN,
  send,
  notify,
  /** Sends a server request; resolves with the client's whole answer. */
  ask: (method, params, id = nextId++) =>
    new Promise((resolve) => {
      waiting.set(id, resolve);
      send({ id, method, params: { threadId: THREAD, turnId: TURN, ...params } });
    }),
  item: (stage, item) => notify(`item/${stage}`, { item }),
  say: (text, id = 'msg-1') => notify('item/completed', { item: { type: 'agentMessage', id, text } }),
  end: (status = 'completed', error = null) => notify('turn/completed', { turn: { id: TURN, status, error } }),
};

const SANDBOX = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const opened = (params) => ({
  thread: { id: params.threadId ?? THREAD },
  approvalPolicy: params.approvalPolicy,
  approvalsReviewer: params.approvalsReviewer,
  sandbox: { type: SANDBOX[params.sandbox] },
  ...scenario.applied,
});

const methods = {
  initialize: () => ({ userAgent: 'fake/0.180.0', codexHome: '/x', platformFamily: 'unix', platformOs: 'linux' }),
  'thread/start': opened,
  'thread/resume': opened,
  'turn/start': () => {
    setImmediate(async () => {
      notify('turn/started', { turn: { id: TURN, status: 'inProgress' } });
      await scenario.turn?.(api);
    });
    return { turn: { id: TURN, status: 'inProgress' } };
  },
  'turn/interrupt': () => {
    setImmediate(() => api.end('interrupted'));
    return {};
  },
  ...scenario.methods,
};

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  fs.appendFileSync(logFile, `${line}\n`);
  const message = JSON.parse(line);
  if (!message.method) {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  } else if (message.id !== undefined) {
    try {
      const method = methods[message.method];
      if (!method) throw Object.assign(new Error(`unknown variant \`${message.method}\``), { code: -32600 });
      send({ id: message.id, result: method(message.params, api) });
    } catch (err) {
      send({ id: message.id, error: { code: err.code ?? -32600, message: err.message } });
    }
  }
});
input.on('close', () => process.exit(0));
