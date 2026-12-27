/**
 * Landing page video: a planning reply becomes a job chain. Two jobs run in parallel worktrees, merge back,
 * then the third one builds on both. The chain and the merges are the app's own; only the agents are scripted.
 */
import assert from 'node:assert/strict';

const PLAN_PROMPT = 'Plan the next update as separate jobs';

const REPLY = `Three jobs for the next update. The first two touch different files, so they can run at the same time.

**Job 1: Delivery board (waits for: nothing)**
\`\`\`
Build the delivery board: list open parcels with their station and reward. Add a test.
\`\`\`

**Job 2: Asteroid radar (waits for: nothing)**
\`\`\`
Build the asteroid radar: warn when a rock is close to the ship. Add a test.
\`\`\`

**Job 3: Cockpit HUD (after Job 1 and 2)**
\`\`\`
Build the cockpit HUD: show the delivery board and the radar warning on screen.
\`\`\``;

const testFile = (module, name, title, body) => `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ${name} } from '../src/${module}.js';

test('${title}', () => {
  ${body}
});
`;

/** One job's turn: a three-step plan with real file changes and a real test run. */
const jobTurn = (match, { plan, think, files, pause, say }) => ({
  match,
  limits: [0.31, 0.44],
  steps: [
    { plan },
    { think },
    { wait: pause },
    { write: files[0][0], content: files[0][1] },
    { plan, done: 1 },
    { wait: pause },
    { write: files[1][0], content: files[1][1] },
    { plan, done: 2 },
    { wait: pause },
    { run: 'npm test' },
    { plan, done: 3 },
    { say: `${say}\n\nJOB DONE` },
  ],
});

const BOARD = jobTurn('Build the delivery board', {
  plan: ['List the open parcels', 'Test the board', 'Run the tests'],
  think: 'Parcels already know their destination. The board only has to filter and format them.',
  files: [
    ['src/board.js', "export const openParcels = (parcels) => parcels.filter((p) => !p.delivered).map((p) => `${p.from} → ${p.to}  50 cr`);\n"],
    ['test/board.test.js', testFile('board', 'openParcels', 'delivered parcels leave the board', "assert.deepEqual(openParcels([{ from: 'Luna', to: 'Ceres', delivered: true }]), []);")],
  ],
  pause: 3200,
  say: 'The delivery board lists every open parcel. Tests pass.',
});

const RADAR = jobTurn('Build the asteroid radar', {
  plan: ['Measure the distance', 'Test the warning', 'Run the tests'],
  think: 'A rock is a threat when it is closer than the radar range.',
  files: [
    ['src/radar.js', 'export const RANGE = 120;\n\nexport const threats = (rocks, ship) => rocks.filter((r) => Math.hypot(r.x - ship.x, r.y - ship.y) < RANGE);\n'],
    ['test/radar.test.js', testFile('radar', 'threats', 'a distant rock is no threat', 'assert.equal(threats([{ x: 600, y: 0 }], { x: 0, y: 0 }).length, 0);')],
  ],
  pause: 3600,
  say: 'The radar warns about rocks within range. Tests pass.',
});

const HUD = jobTurn('Build the cockpit HUD', {
  plan: ['Join board and radar', 'Test the HUD', 'Run the tests'],
  think: 'Both modules are merged, so the HUD can import them.',
  files: [
    ['src/hud.js', "import { openParcels } from './board.js';\nimport { threats } from './radar.js';\n\nexport const hud = (parcels, rocks, ship) => ({ parcels: openParcels(parcels), warning: threats(rocks, ship).length > 0 });\n"],
    ['test/hud.test.js', testFile('hud', 'hud', 'an empty sky raises no warning', 'assert.equal(hud([], [], { x: 0, y: 0 }).warning, false);')],
  ],
  pause: 1400,
  say: 'The HUD shows open parcels and the radar warning. Tests pass.',
});

/** The scene at one size. `parked` and `rest` are empty spots for the pointer at that size, in CSS pixels. */
export const jobChainScene = ({ name, page: size, parked, rest }) => ({
  speed: 2,
  agents: {
    claude: [{ match: PLAN_PROMPT, limits: [0.3, 0.43], steps: [{ say: REPLY }] }, BOARD, RADAR, HUD],
  },

  async run({ app, openPage, log }) {
    const { git, originGit } = app.project;
    const workspace = await app.openProject({ autoPush: true });
    const chat = await app.createChat(workspace, { title: 'Next update' });
    const { turnId } = await app.sendPrompt(chat, PLAN_PROMPT);
    await app.waitForIdle(chat);
    await app.waitFor('the planning turn to settle', () => git('status', '--porcelain') === '');

    const { page, pointer, record, check } = await openPage(size);
    const runButton = page.getByRole('button', { name: 'Run as chain' });
    await runButton.waitFor();
    // The header first shows the agent as missing while its models load
    await page.waitForFunction(() => !/Loading models|Not found/.test(document.body.textContent));
    // Park the pointer on empty space, clear of the reply
    await pointer.move(parked);
    await pointer.show(true);

    const panel = page.locator('.chain-dialog');
    const jobRows = page.locator('.chain-job-row');
    const hold = (ms) => page.waitForTimeout(ms);
    await record(
      name,
      async ({ speedUp }) => {
        await hold(2200);
        await pointer.click(runButton);
        await panel.waitFor();
        await hold(2200);
        await pointer.click(page.getByRole('button', { name: /Start chain/ }));
        await page.locator('.chain-job-row.status-running').nth(1).waitFor();
        await hold(2400);

        // Inside one job: its plan and tool calls move while the other runs beside it
        await pointer.click(jobRows.first().getByRole('button', { name: 'Chat' }));
        await hold(3800);

        await pointer.click(page.locator('#btn-activity-board'));
        const rows = page.locator('.activity-row');
        await rows.filter({ hasText: 'Asteroid radar' }).waitFor();
        await check('both jobs on the Activity board');
        await hold(1200);
        // Both merged: the last job starts, on the work branch
        await speedUp(4, () => rows.filter({ hasText: 'Cockpit HUD' }).waitFor({ timeout: 30_000 }));
        await hold(1400);
        await pointer.click(page.getByRole('button', { name: 'Close' }).last());
        await pointer.click(page.locator('.chain-pill').first());
        await hold(900);
        await speedUp(3, () => panel.locator('.chain-job-row.status-done').nth(2).waitFor({ timeout: 30_000 }));
        await pointer.move(rest);
        await pointer.show(false);
        await hold(2800);
      },
      { master: true }
    );

    const { chains } = await app.api('GET', '/api/job-chains');
    const [chainDone] = chains;
    assert.equal(chainDone.status, 'done', `${chainDone.status}: ${chainDone.pauseReason} ${chainDone.pauseMessage ?? ''}`);
    assert.deepEqual(chainDone.jobs.map((j) => j.status), ['done', 'done', 'done']);
    assert.match(originGit('show', 'work:src/hud.js'), /radar\.js/);
    assert.equal(git('rev-parse', 'HEAD'), originGit('rev-parse', 'work'));
    assert.equal(git('worktree', 'list').split('\n').length, 1);
    log(`Planning turn ${turnId} → chain done.`);
  },
});

export default jobChainScene({
  name: 'job-chain',
  page: { width: 1600, height: 1000, zoom: 1.25 },
  parked: { x: 770, y: 610 },
  rest: { x: 1110, y: 640 },
});
