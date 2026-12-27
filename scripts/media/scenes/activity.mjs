/** Screenshot: the activity board with running chats on three agents, one of them waiting for approval. */
import { widenSidebar } from '../lib/streak-chat.mjs';

/** A turn that reaches `done` of its plan's steps and then stays busy. */
const busy = (match, plan, done, extra = []) => ({
  match,
  limits: [0.38, 0.52],
  steps: [{ plan, done }, ...extra, { wait: 600_000 }, { say: 'Done.' }],
});

const CHATS = [
  { title: 'Asteroid radar', backend: 'claude-code', prompt: 'Add a radar for incoming asteroids', steps: '2/5 steps' },
  { title: 'Station shop', backend: 'codex', prompt: 'Build a shop where stations sell fuel', steps: '1/4 steps' },
  { title: 'Touch controls', backend: 'lmstudio', prompt: 'Add touch controls for phones', steps: '3/4 steps' },
  { title: 'Release 0.4', backend: 'claude-code', prompt: 'Prepare the 0.4 release', steps: '2/3 steps', ask: true },
];

export default {
  speed: 4,
  agents: {
    claude: [
      busy('radar', ['Track asteroid positions', 'Compute the warning range', 'Draw the radar ring', 'Blink when close', 'Test it'], 2),
      busy('0.4 release', ['Run the tests', 'Bump the version', 'Tag the release'], 2, [{ run: 'git tag v0.4.0', output: '', ask: true }]),
    ],
    codex: [busy('shop', ['List the goods', 'Add the shop screen', 'Charge credits', 'Test purchases'], 1)],
    local: [busy('touch controls', ['Read the input code', 'Add an on-screen pad', 'Map it to thrust', 'Test on a small screen'], 3)],
  },

  async run({ app, openPage }) {
    const workspace = await app.openProject({ autoPush: true });
    for (const c of CHATS) {
      const chat = await app.createChat(workspace, { title: c.title, backend: c.backend, approvalMode: c.ask ? 'ask' : 'auto-all' });
      await app.sendPrompt(chat, c.prompt);
    }
    await app.waitFor('every chat to reach its step', async () => {
      const { sessions } = await app.api('GET', '/api/sessions');
      return sessions.filter((s) => s.running).length === CHATS.length && sessions.some((s) => s.waitingForApproval);
    });
    // A slightly smaller zoom than the other shots, so all four chats fit without scrolling
    const { page, screenshot } = await openPage({ zoom: 1600 / 1440 });
    await widenSidebar(page);
    await page.locator('#btn-activity-board').click();
    for (const c of CHATS) await page.locator('.activity-row', { hasText: c.title }).getByText(c.steps).waitFor();
    await page.mouse.move(0, 0);
    // Lets the elapsed times and the forecast settle
    await page.waitForTimeout(3000);
    await screenshot('activity');
  },
};
