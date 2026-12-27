/** Proves the rig end to end: one real turn, one 1600×1000 PNG and one short MP4. */
const FUEL = `import { MAX_FUEL } from './ship.js';

/** Share of fuel left (0 to 1) and the colour of the gauge. */
export function fuelGauge(ship) {
  const level = Math.max(0, Math.min(1, ship.fuel / MAX_FUEL));
  return { level, color: level > 0.5 ? '#4ade80' : level > 0.2 ? '#fbbf24' : '#f87171' };
}
`;
const FUEL_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fuelGauge } from '../src/fuel-gauge.js';

test('the gauge turns red when fuel is low', () => {
  assert.equal(fuelGauge({ fuel: 100 }).color, '#4ade80');
  assert.equal(fuelGauge({ fuel: 10 }).color, '#f87171');
});
`;
const PLAN = ['Add the fuel gauge logic', 'Draw it on the canvas', 'Test it'];

export default {
  agents: {
    claude: [
      {
        match: 'fuel gauge',
        steps: [
          { think: 'The ship already tracks fuel. A small pure function can turn it into a level and a colour.' },
          { say: "I'll start with how the ship tracks fuel." },
          { plan: PLAN },
          { read: 'src/ship.js' },
          { write: 'src/fuel-gauge.js', content: FUEL },
          { plan: PLAN, done: 1 },
          { edit: 'src/main.js', find: "import { createShip,", replace: "import { fuelGauge } from './fuel-gauge.js';\nimport { createShip," },
          {
            edit: 'src/main.js',
            find: '  requestAnimationFrame(frame);\n}',
            replace: '  const gauge = fuelGauge(ship);\n  ctx.fillStyle = gauge.color;\n  ctx.fillRect(16, 16, 120 * gauge.level, 8);\n  requestAnimationFrame(frame);\n}',
          },
          { plan: PLAN, done: 2 },
          { write: 'test/fuel-gauge.test.js', content: FUEL_TEST },
          { run: 'npm test' },
          { plan: PLAN, done: 3 },
          { say: 'The fuel gauge is in the top-left corner. It goes from green to amber to red as the tank empties, and the tests pass.' },
        ],
      },
    ],
  },
  speed: 2,

  async run({ app, openPage }) {
    const workspace = await app.openProject({ autoPush: true });
    const chat = await app.createChat(workspace, { title: 'Fuel gauge' });
    const { page, pointer, record, screenshot } = await openPage();
    const composer = page.locator('#chat-composer');
    await composer.waitFor();
    await pointer.show(true);
    await record('smoke', async () => {
      await pointer.type(composer, 'Add a fuel gauge to the ship, with a test');
      await page.keyboard.press('Enter');
      await page.getByText('the tests pass').first().waitFor();
      await app.waitForIdle(chat);
    });
    await pointer.show(false);
    await screenshot('smoke');
  },
};
