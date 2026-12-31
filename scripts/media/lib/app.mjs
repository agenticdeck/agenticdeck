/** Starts the isolated AgenticDeck (daemon, web UI, stand-in agents) and offers its API to scenes. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startLocalModel } from '../stand-ins/local-model.mjs';
import { validateAgents } from '../stand-ins/script.mjs';
import { buildIsolatedEnv, findFreePort, RIG_DIR } from './env.mjs';
import { createProject, writeGitConfig } from './project.mjs';

/** Placeholder names; a scene that shows model names sets its own `localModel` / `codexModels`. */
const LOCAL_MODEL = 'demo-coder-30b';
const CODEX_MODELS = ['demo-codex', 'demo-codex-mini'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `claude` and `codex` in the run's own bin folder, first on PATH. */
export function installStandIns(run) {
  for (const name of ['claude', 'codex']) {
    const target = path.join(RIG_DIR, 'stand-ins', `${name}.mjs`);
    fs.writeFileSync(path.join(run.bin, name), `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`, { mode: 0o755 });
  }
}

function startDaemonProcess(env, logFile) {
  const log = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(RIG_DIR, 'lib', 'daemon-entry.mjs')], { env, cwd: env.HOME, stdio: ['pipe', 'pipe', log] });
  fs.closeSync(log);
  child.stdin.on('error', () => {});
  const ready = new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`The daemon did not start in 30 s (log: ${logFile})`)), 30_000);
    child.stdout.on('data', (d) => {
      fs.appendFileSync(logFile, d);
      out += d;
      const url = /^READY (\S+)$/m.exec(out)?.[1];
      if (url) {
        clearTimeout(timer);
        resolve(url);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The daemon exited (code ${code}). Run "pnpm build" first. Log:\n${fs.readFileSync(logFile, 'utf8').slice(-1500)}`));
    });
  });
  return { child, ready };
}

export async function startApp(run, scene) {
  validateAgents(scene.agents);
  const localModels = scene.localModels ?? [scene.localModel ?? LOCAL_MODEL];
  const [localModel] = localModels;
  const claimDir = path.join(run.state, 'claims');
  const scriptFile = path.join(run.state, 'script.json');
  fs.mkdirSync(claimDir, { recursive: true });
  fs.writeFileSync(scriptFile, JSON.stringify({ agents: scene.agents ?? {}, speed: scene.speed ?? 1, codexModels: scene.codexModels ?? CODEX_MODELS }));
  writeGitConfig(run);
  installStandIns(run);

  const port = await findFreePort();
  const env = buildIsolatedEnv(run, port, { AGENTICDECK_MEDIA_SCRIPT: scriptFile, AGENTICDECK_MEDIA_CLAIMS: claimDir });
  const project = createProject(run, env, scene.projectFiles);
  const model = await startLocalModel({ scriptFile, claimDir, models: localModels.map((id) => ({ id, contextLength: 65536 })) });
  const logFile = path.join(run.root, 'daemon.log');
  const daemon = startDaemonProcess(env, logFile);
  let url;
  try {
    url = await daemon.ready;
  } catch (err) {
    await model.close();
    throw err;
  }
  const authPath = path.join(env.LOCAL_CODE_HOME, 'daemon-auth.json');
  const { token } = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  const authHeader = { Authorization: `Bearer ${token}` };

  const api = async (method, route, body) => {
    const res = await fetch(`${url}${route}`, {
      method,
      headers: body === undefined ? authHeader : { ...authHeader, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${route} → ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };

  /** Polls until `check` returns something truthy. */
  const waitFor = async (what, check, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
      await sleep(150);
    }
  };

  // Push results go to every window, so one socket sees the pushes of all chats
  const pushes = new Map();
  const socket = new WebSocket(`${url.replace('http', 'ws')}/ws`, { headers: authHeader });
  socket.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.type === 'git_sync' && event.phase === 'push') pushes.set(event.turnId, event);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Could not open the event socket.')), { once: true });
  });

  const app = {
    url,
    token,
    env,
    run,
    project,
    logFile,
    localModel,
    api,
    waitFor,
    /** Opens the project folder in the app; `autoPush` turns on Always push on the `work` branch. */
    async openProject({ autoPush = false } = {}) {
      const { workspace } = await api('POST', '/api/workspaces', { path: project.dir, name: 'star-courier' });
      await api('PUT', `/api/workspaces/${workspace.id}/security`, { trusted: true, allowAutonomousAutoAll: true });
      if (autoPush) await api('PUT', `/api/workspaces/${workspace.id}/git-sync`, { autoPush: true, workBranch: 'work', writeRules: true });
      return workspace;
    },
    /** `backend`: 'claude-code', 'codex' or 'lmstudio' (the local model). `patch` sets anything else the chat stores. */
    async createChat(workspace, { title, backend = 'claude-code', approvalMode = 'auto-all', patch } = {}) {
      const modelId = backend === 'lmstudio' ? localModel : undefined;
      const { session } = await api('POST', '/api/sessions', { workspaceId: workspace.id, title, backend, approvalMode, modelId });
      if (patch) await api('PATCH', `/api/sessions/${session.id}`, patch);
      return session;
    },
    /** Returns `{ turnId }`. */
    sendPrompt: (session, prompt) => api('POST', `/api/sessions/${session.id}/turns`, { prompt }),
    /** Waits until the chat has no running turn. Always push still commits after that: see `waitForPush`. */
    waitForIdle: (session, timeoutMs) =>
      waitFor(`chat ${session.title ?? session.id} to finish`, async () => {
        const { sessions } = await api('GET', '/api/sessions');
        return sessions.find((s) => s.id === session.id && !s.running) ?? null;
      }, timeoutMs),
    /** Waits for the Always push result of a turn; throws if it wasn't pushed. */
    async waitForPush(turnId, timeoutMs) {
      const event = await waitFor('the push', () => pushes.get(turnId), timeoutMs);
      if (event.status !== 'pushed') throw new Error(`Always push: ${event.status}: ${event.message}`);
      return event;
    },
    messages: async (session) => (await api('GET', `/api/sessions/${session.id}/messages`)).messages,
    async close() {
      socket.close();
      if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
        const gone = new Promise((r) => daemon.child.once('exit', r));
        daemon.child.stdin.end();
        await Promise.race([gone, sleep(6000)]);
      }
      await model.close();
    },
  };
  await api('PUT', '/api/settings', {
    localProvider: 'openai',
    openaiBaseUrl: model.baseUrl,
    defaultModelId: localModel,
    chatSyncMachineName: 'Studio PC',
    cliUpdateChecks: false,
  });
  return app;
}
