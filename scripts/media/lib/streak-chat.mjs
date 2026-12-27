/** The finished "delivery streak" chat that the chat, review and phone scenes show. */
export const PROMPT = 'Add a delivery streak bonus: each delivery in a row pays 10 more. Show the streak on screen and add a test.';
export const TITLE = 'Delivery streak bonus';

const PLAN = ['Read how parcels pay out', 'Add the streak bonus', 'Show the streak on screen', 'Test it'];

const STREAK_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createParcel, deliver } from '../src/parcels.js';

test('each delivery in a row pays 10 more', () => {
  const first = deliver(createParcel('Luna', 'Ceres'), 'Ceres');
  const second = deliver(createParcel('Ceres', 'Titan'), 'Titan', first.streak);
  assert.deepEqual([first.reward, second.reward], [50, 60]);
});
`;

const TURN = {
  match: 'delivery streak',
  limits: [0.34, 0.47],
  steps: [
    { plan: PLAN },
    { read: 'src/parcels.js' },
    { plan: PLAN, done: 1 },
    { edit: 'src/parcels.js', find: 'const REWARD = 50;', replace: 'const REWARD = 50;\nconst STREAK_BONUS = 10;' },
    { edit: 'src/parcels.js', find: 'export function deliver(parcel, station) {', replace: 'export function deliver(parcel, station, streak = 0) {' },
    {
      edit: 'src/parcels.js',
      find: 'return { parcel, reward: 0 };\n  return { parcel: { ...parcel, delivered: true }, reward: REWARD };',
      replace: 'return { parcel, reward: 0, streak };\n  const reward = REWARD + streak * STREAK_BONUS;\n  return { parcel: { ...parcel, delivered: true }, reward, streak: streak + 1 };',
    },
    { plan: PLAN, done: 2 },
    { edit: 'src/main.js', find: 'let last = performance.now();', replace: 'let last = performance.now();\nlet streak = 0;' },
    { edit: 'src/main.js', find: 'if (asteroids.some((a) => hits(a, ship))) ship = createShip();', replace: 'if (asteroids.some((a) => hits(a, ship))) {\n    ship = createShip();\n    streak = 0;\n  }' },
    {
      edit: 'src/main.js',
      find: '  requestAnimationFrame(frame);\n}',
      replace: "  ctx.fillStyle = '#fbbf24';\n  ctx.fillText(`Streak x${streak}`, 16, 24);\n  requestAnimationFrame(frame);\n}",
    },
    { plan: PLAN, done: 3 },
    { write: 'test/streak.test.js', content: STREAK_TEST },
    { run: 'npm test' },
    { plan: PLAN, done: 4 },
    {
      say: 'Streaks are in: every delivery in a row pays 10 more, and hitting an asteroid resets the count. The tests pass.\n\nHow it works:\n- The first parcel pays 50, the next 60, then 70\n- A wrong station pays nothing and keeps the streak\n- Hitting an asteroid sends the streak back to zero\n- The current streak shows in the top-left corner\n- The parcel tests from before still pass unchanged\n\nChanged files:\n- `src/parcels.js`: streak bonus\n- `src/main.js`: streak counter on screen\n- `test/streak.test.js`: new test',
    },
  ],
};

/** Scene fields that script the turn. */
export const streakScript = { speed: 4, agents: { claude: [TURN] } };

/** Creates the chat and runs the turn through to its push. */
export async function runStreakChat(app) {
  const workspace = await app.openProject({ autoPush: true });
  const chat = await app.createChat(workspace, { title: TITLE });
  const { turnId } = await app.sendPrompt(chat, PROMPT);
  await app.waitForPush(turnId);
  return chat;
}

/** Widens the sidebar so the project name isn't cut off. */
export async function widenSidebar(page, width = 300) {
  await page.evaluate((w) => localStorage.setItem('localcode.sidebarWidth', String(w)), width);
  await page.reload({ waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
}
