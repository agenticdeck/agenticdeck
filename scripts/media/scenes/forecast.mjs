/** Screenshot: the Dashboard with a job chain that is predicted to hit a plan limit and move to another agent. */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { widenSidebar } from '../lib/streak-chat.mjs';

const MINUTE = 60_000;

/** Past runs per agent: minutes of work, then percentage points used of the 5-hour and weekly windows. */
const HISTORY = {
  'claude-code': [[14, 13, 2], [22, 17, 3], [11, 10, 1], [18, 15, 2], [25, 19, 3], [16, 14, 2], [20, 16, 2]],
  codex: [[9, 7, 1], [15, 11, 2], [12, 9, 1], [10, 8, 1], [18, 12, 2], [13, 9, 1]],
};

const JOBS = [
  { id: 'gauge', title: 'Fuel gauge', prompt: 'Add a fuel gauge to the ship' },
  { id: 'radar', title: 'Asteroid radar', prompt: 'Add a radar for incoming asteroids' },
  { id: 'shop', title: 'Station shop', prompt: 'Build a shop where stations sell fuel' },
  { id: 'touch', title: 'Touch controls', prompt: 'Add touch controls for phones', backend: 'codex' },
  { id: 'playtest', title: 'Playtest fixes', prompt: 'Play a full run and fix what breaks' },
];

/**
 * Demo history, written into the run's own database: the stand-ins answer in seconds, so real runs would
 * predict a chain of a few seconds.
 */
function seedHistory(dbFile, windows, models) {
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 5000');
  const insert = db.prepare(
    `INSERT INTO run_samples (source_key, backend, model, thinking_mode, started_at, ended_at, waited_ms, outcome, quota_json)
     VALUES (?, ?, ?, 'default', ?, ?, 0, 'completed', ?)`,
  );
  const now = Date.now();
  for (const [backend, runs] of Object.entries(HISTORY)) {
    runs.forEach(([minutes, short, week], i) => {
      const endedAt = now - (runs.length - i) * 45 * MINUTE;
      const quota = windows
        .filter((w) => w.backend === backend)
        .map((w) => ({
          group: w.group,
          label: w.label,
          before: 10,
          after: 10 + (/week/i.test(w.label) ? week : short),
          resetsAtBefore: null,
          resetsAtAfter: null,
          unusable: null,
        }));
      insert.run(`demo:${backend}:${i}`, backend, models[backend] ?? '', endedAt - minutes * MINUTE, endedAt, JSON.stringify(quota));
    });
  }
  db.close();
}

export default {
  speed: 4,
  agents: {
    claude: [
      { match: 'Check the save file', limits: [0.57, 0.41], steps: [{ say: 'The save file loads.' }] },
      {
        match: 'fuel gauge',
        limits: [0.58, 0.41],
        steps: [{ plan: ['Read the ship state', 'Draw the gauge', 'Warn when low', 'Test it'], done: 1 }, { wait: 600_000 }, { say: 'JOB DONE' }],
      },
    ],
    codex: [{ match: 'Check the docs', limits: [0.18, 0.31], steps: [{ say: 'The docs match.' }] }],
    local: [],
  },

  async run({ app, openPage }) {
    const workspace = await app.openProject({ autoPush: true });
    // One finished turn per agent, so each has plan usage to report
    const claude = await app.createChat(workspace, { title: 'Save file', backend: 'claude-code' });
    await app.sendPrompt(claude, 'Check the save file');
    await app.waitForIdle(claude);
    const codex = await app.createChat(workspace, { title: 'Docs', backend: 'codex' });
    await app.sendPrompt(codex, 'Check the docs');
    await app.waitForIdle(codex);

    const { chain } = await app.api('POST', '/api/job-chains', {
      workspaceId: workspace.id,
      sourceSessionId: claude.id,
      title: 'Version 0.4',
      autoResume: true,
      allowAgentFallback: true,
      fallbackAgents: [{ backend: 'codex', model: null }],
      jobs: JOBS.map(({ backend = 'claude-code', ...job }) => ({ ...job, backend, approvalMode: 'auto-all', dependsOn: [] })),
    });
    await app.waitFor('the first job to start', async () => {
      const { sessions } = await app.api('GET', '/api/sessions');
      return sessions.some((s) => s.running);
    });

    const forecast = await app.waitFor('plan usage of both agents', async () => {
      const f = await app.api('GET', '/api/forecast');
      const agents = new Set(f.quota?.windows.map((w) => w.backend));
      return agents.has('claude-code') && agents.has('codex') ? f : null;
    });
    const models = Object.fromEntries(forecast.items.map((i) => [i.backend, i.model ?? '']));
    seedHistory(path.join(app.env.LOCAL_CODE_HOME, 'state.db'), forecast.quota.windows, models);
    await app.waitFor('the predicted limit', async () => {
      const { quota } = await app.api('GET', '/api/forecast');
      return quota.limits.some((l) => l.chainId === chain.id && l.action === 'moves');
    });

    const { page, screenshot } = await openPage({ zoom: 1600 / 1440 });
    await widenSidebar(page);
    await page.locator('#btn-activity-board').click();
    await page.getByRole('tab', { name: 'Dashboard' }).click();
    await page.getByText(/moves to Codex/).first().waitFor();
    await page.mouse.move(0, 0);
    // Lets the elapsed times and the forecast settle
    await page.waitForTimeout(3000);
    await screenshot('forecast');
  },
};
