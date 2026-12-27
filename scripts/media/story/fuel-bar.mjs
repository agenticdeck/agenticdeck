/**
 * One story told across the feature clips: a local model starts a fuel bar for Star Courier, then Claude Code
 * finishes it in the same chat. Scenes share it so their clips cut together.
 */
export const CHAT_TITLE = 'Fuel bar';
export const BRANCH = 'fuel-bar';
export const LOCAL_MODELS = ['gpt-oss-20b', 'qwen3-coder'];
export const PICKED_MODEL = LOCAL_MODELS[1];
/** Same frame for every clip: 1920×1080 with a 1280×720 layout. */
export const VIEW = { width: 1920, height: 1080, zoom: 1.5 };
export const PROMPT = 'Add a fuel bar to the game screen. Turn it red when fuel is low, and test it.';

const DRAW = `  ctx.fillStyle = '#1e293b';
  ctx.fillRect(16, 16, 120, 8);
  ctx.fillStyle = '#4ade80';
  ctx.fillRect(16, 16, (120 * ship.fuel) / MAX_FUEL, 8);
`;

export const localTurn = {
  match: 'fuel bar to the game',
  steps: [
    { say: "I'll check how the game screen is drawn." },
    { read: 'src/main.js' },
    { edit: 'src/main.js', find: 'createShip, move, thrust }', replace: 'createShip, MAX_FUEL, move, thrust }' },
    { edit: 'src/main.js', find: '  requestAnimationFrame(frame);\n}', replace: `${DRAW}  requestAnimationFrame(frame);\n}` },
    { say: 'The fuel bar is in the top-left corner and shrinks as you thrust.\n\n**Still to do:** the red low-fuel colour and a test.' },
  ],
};

const FUEL = `import { MAX_FUEL } from './ship.js';

export function fuelBar(fuel) {
  const level = Math.max(0, Math.min(1, fuel / MAX_FUEL));
  return { level, color: level > 0.2 ? '#4ade80' : '#f87171' };
}
`;

const FUEL_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fuelBar } from '../src/fuel.js';

test('the fuel bar turns red when fuel is low', () => {
  assert.equal(fuelBar(80).color, '#4ade80');
  assert.equal(fuelBar(10).color, '#f87171');
});
`;

export const claudeTurn = {
  match: 'continue the work',
  cost: null, // no made-up price on screen
  steps: [
    { say: 'The fuel bar is already drawn. The red warning and a test are left.' },
    { run: 'git status --short --branch' },
    { write: 'src/fuel.js', content: FUEL },
    { edit: 'src/main.js', find: DRAW.slice(DRAW.indexOf("  ctx.fillStyle = '#4ade80'")), replace: `  const bar = fuelBar(ship.fuel);
  ctx.fillStyle = bar.color;
  ctx.fillRect(16, 16, 120 * bar.level, 8);
` },
    { edit: 'src/main.js', find: "import { createShip, MAX_FUEL,", replace: "import { fuelBar } from './fuel.js';\nimport { createShip," },
    { write: 'test/fuel.test.js', content: FUEL_TEST },
    { run: 'npm test' },
    { say: 'Finished on top of the local model\'s work: the bar turns **red below 20%**, and the tests pass.' },
  ],
};

/** Empty margin beside the chat: the pointer ends one clip and starts the next here. */
export const REST = { x: 1230, y: 400 };

/** Wheels the chat down to its last message, as a viewer would. */
export async function scrollToEnd(page) {
  await page.mouse.move(VIEW.width / VIEW.zoom / 2, VIEW.height / VIEW.zoom / 2);
  for (let i = 0; i < 24; i++) {
    await page.mouse.wheel(0, 90);
    await new Promise((r) => setTimeout(r, 40));
  }
}
