/**
 * Landing page screenshot: an agent builds a Godot scene and looks at its render. The agent is scripted;
 * the files it writes are the project in `godot/`, and the frame it reads is rendered by a real Godot.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RIG_DIR } from '../lib/env.mjs';
import { installGodot } from '../lib/godot.mjs';

const source = (rel) => fs.readFileSync(path.join(RIG_DIR, 'godot', rel), 'utf8');
const inProject = (rel) => [`godot/${rel}`, source(rel)];

/** Already in the repo when the chat starts; the agent writes the scene and its scripts. */
const EXISTING = ['.gitignore', 'project.godot', 'shaders/planet.gdshader', 'shaders/planet_ring.gdshader', 'shaders/space_sky.gdshader'];
const WRITTEN = ['scripts/courier_ship.gd', 'scripts/parcel_trail.gd', 'scripts/asteroid_belt.gd', 'scenes/delivery_run.tscn'];
const RENDER = 'godot --path godot --write-movie render/frame.png --fixed-fps 30 --quit-after 30 --quiet';
const FRAME = 'godot/render/frame00000029.png';
const PROMPT = 'Build the delivery run scene in Godot: the courier ship towing parcels past a ringed planet. Render it and show me.';
const DONE = 'The delivery run is ready';

export default {
  speed: 4,
  // The empty .gitkeep files make git list each new file, not just its folder
  projectFiles: { ...Object.fromEntries(EXISTING.map(inProject)), 'godot/scenes/.gitkeep': '', 'godot/scripts/.gitkeep': '' },
  agents: {
    claude: [
      {
        match: 'delivery run',
        limits: [0.27, 0.41],
        steps: [
          { say: "I'll build it from simple shapes, then render a real frame to check it." },
          { read: 'godot/project.godot' },
          ...WRITTEN.map((rel) => ({ write: `godot/${rel}`, content: source(rel) })),
          { run: `mkdir -p godot/render && ${RENDER}`, description: 'Render one second of the scene' },
          { read: FRAME },
          {
            say: `${DONE}: the courier tows three parcels past the ringed planet, over an asteroid belt. The frame above is a real render.`,
          },
        ],
      },
    ],
  },

  async run({ app, openPage, log }) {
    installGodot(app.run);
    const workspace = await app.openProject();
    const chat = await app.createChat(workspace, { title: 'Delivery run scene' });
    const { page, screenshot } = await openPage({ width: 1600, height: 1000, zoom: 1.25 });
    const composer = page.locator('#chat-composer');
    await composer.fill(PROMPT);
    await composer.press('Enter');
    await page.getByText(DONE).first().waitFor({ timeout: 90_000 });
    await app.waitForIdle(chat);

    const messages = await app.messages(chat);
    const frame = messages.find((m) => m.images?.length);
    assert.ok(frame, `No rendered frame in the chat. ${messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n').slice(-800)}`);
    assert.deepEqual(
      Buffer.from(frame.images[0].data, 'base64'),
      fs.readFileSync(path.join(app.project.dir, FRAME)),
      'The image in the chat is not the rendered file'
    );
    await page.locator('.tool-image-thumb img').evaluate((img) => img.decode());
    // The changed files, beside the chat
    // Left out of the shot: the Git drawer's folder row (it prints the temporary run folder) and the jump buttons
    await page.addStyleTag({ content: '.change-folder, .chat-jump-buttons { display: none; }' });
    await page.getByRole('button', { name: /^main/ }).first().click();
    const drawer = page.locator('.right-drawer');
    await drawer.getByText('delivery_run.tscn').first().waitFor();
    await drawer.getByText('Working Tree').evaluate((el) => el.closest('.panel-block').scrollIntoView({ block: 'start' }));
    // The render command, its frame and the reply, read top to bottom
    await page.waitForTimeout(500);
    await page.getByText('Render one second of the scene').first().evaluate((el) => {
      let scroller = el.parentElement;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
        scroller = scroller.parentElement;
      }
      scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 17;
    });
    await page.mouse.move(0, 0);
    await page.waitForTimeout(1500);
    await screenshot('godot');
    // Lossless: the same pixels in a smaller file
    const shot = path.join(app.run.staging, 'godot.png');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', shot, '-pred', 'mixed', '-compression_level', '100', `${shot}.opt.png`]);
    fs.renameSync(`${shot}.opt.png`, shot);
    log('Rendered frame shown in the chat.');
  },
};
