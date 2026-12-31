/** The browser side of a scene: pages at an exact size, screenshots, recordings and the privacy check. */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { CACHE_DIR } from './env.mjs';
import { exportMp4, jpegSize, optimisePng, pngSize, retime } from './ffmpeg.mjs';
import { createPointer, installPointer } from './pointer.mjs';
import { checkPage } from './privacy.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadPlaywright() {
  try {
    return createRequire(path.join(CACHE_DIR, 'package.json'))('playwright');
  } catch {
    throw new Error('Playwright is not installed. Run: node scripts/media/run.mjs --setup');
  }
}

export async function openStudio({ app, run, env, terms, sceneName }) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(CACHE_DIR, 'browsers');
  const { chromium } = loadPlaywright();
  // One browser per zoom: video frames only come at full density when the scale is a browser flag
  const browsers = new Map();
  const browserFor = async (zoom) => {
    if (!browsers.has(zoom)) {
      const args = ['--force-color-profile=srgb', '--hide-scrollbars', '--font-render-hinting=none', `--force-device-scale-factor=${zoom}`];
      browsers.set(zoom, await chromium.launch({ env, args }));
    }
    return browsers.get(zoom);
  };
  const outputs = [];
  // Frames can take hundreds of MB, so they stay off /tmp (memory on many systems)
  const framesRoot = path.join(CACHE_DIR, 'frames', run.id);

  /**
   * A page whose captures are exactly `width`×`height` pixels. `zoom` > 1 makes the interface larger:
   * the layout gets fewer CSS pixels, drawn at a higher density.
   */
  async function openPage({ width = 1600, height = 1000, zoom = 1, route = '/', ...contextOptions } = {}) {
    const viewport = { width: Math.round(width / zoom), height: Math.round(height / zoom) };
    if (viewport.width * zoom !== width || viewport.height * zoom !== height) {
      throw new Error(`zoom ${zoom} doesn't divide ${width}×${height} into whole pixels.`);
    }
    const browser = await browserFor(zoom);
    const context = await browser.newContext({ viewport, deviceScaleFactor: zoom, colorScheme: 'dark', locale: 'en-US', timezoneId: 'UTC', ...contextOptions });
    if (app.token) {
      await context.addCookies([{ name: 'lc_local_auth', value: app.token, url: app.url, httpOnly: true, sameSite: 'Strict' }]);
    }
    await context.addInitScript(installPointer);
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error(`  page error: ${err.message}`));
    await page.goto(`${app.url}${route}`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const pointer = createPointer(page, viewport);
    const check = (where) => checkPage(page, terms, `${sceneName}, ${where}`);

    /** Saves `<name>.png` at the exact page size. */
    async function screenshot(name) {
      await check(`screenshot ${name}`);
      const file = path.join(run.staging, `${name}.png`);
      const png = await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
      await check(`screenshot ${name}`);
      const size = pngSize(png);
      if (size.width !== width || size.height !== height) throw new Error(`${name}.png is ${size.width}×${size.height}, expected ${width}×${height}.`);
      await optimisePng(file, env);
      outputs.push({ file: `${name}.png`, ...size });
    }

    /**
     * Records while `action` runs; saves `<name>.mp4` and `<name>-poster.jpg`. `posterAt` is in seconds (default: the end).
     * `master` also keeps a high-quality `<name>.mp4` in the masters folder.
     * `action` gets `{ speedUp }`: `await speedUp(4, () => …)` plays that wait four times faster.
     */
    async function record(name, action, { fps = 30, posterAt, tail = 600, master = false } = {}) {
      const dir = path.join(framesRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      const frames = [];
      let failure = null;
      let recording = true;
      // The page text is checked all along, not only at the end
      const watcher = (async () => {
        while (recording && !failure) {
          await check(`video ${name}`).catch((err) => (failure = err));
          await sleep(250);
        }
      })();
      await page.screencast.start({
        size: { width, height },
        quality: 95,
        fps,
        onFrame: ({ data }) => {
          const file = path.join(dir, `${String(frames.length).padStart(6, '0')}.jpg`);
          fs.writeFileSync(file, data);
          frames.push({ file, at: performance.now() });
        },
      });
      const spans = [];
      const speedUp = async (factor, wait) => {
        const from = performance.now();
        try {
          return await wait();
        } finally {
          spans.push({ from, to: performance.now(), factor });
        }
      };
      let endedAt;
      try {
        await action({ speedUp });
        await sleep(tail);
      } finally {
        endedAt = performance.now();
        recording = false;
        await page.screencast.stop();
        await watcher;
      }
      if (failure) throw failure;
      const captured = frames[0] && jpegSize(fs.readFileSync(frames[0].file));
      if (captured?.width !== width || captured?.height !== height) {
        throw new Error(`Video ${name}: frames are ${captured?.width}×${captured?.height}, expected ${width}×${height}.`);
      }
      await check(`video ${name}`);
      // A still ending sends no new frames: repeat the last one so the video keeps its full length
      const kept = frames.filter((f) => f.at <= endedAt);
      if (kept.length > 0) kept.push({ file: kept.at(-1).file, at: endedAt });
      const info = await exportMp4({
        frames: retime(kept, spans),
        outFile: path.join(run.staging, `${name}.mp4`),
        posterFile: path.join(run.staging, `${name}-poster.jpg`),
        masterFile: master ? path.join(run.staging, `${name}-master.mp4`) : undefined,
        width, height, fps, posterAt, env,
      });
      if (info.codec !== 'h264' || info.pixFmt !== 'yuv420p' || info.width !== width || info.height !== height) {
        throw new Error(`${name}.mp4 has the wrong format: ${JSON.stringify(info)}`);
      }
      outputs.push({ file: `${name}.mp4`, ...info, frames: kept.length }, { file: `${name}-poster.jpg`, width, height });
      if (master) outputs.push({ file: `${name}-master.mp4`, masterAs: `${name}.mp4`, ...info, frames: kept.length });
    }

    return { page, pointer, screenshot, record, check };
  }

  return {
    openPage,
    outputs,
    async close() {
      for (const browser of browsers.values()) await browser.close();
      fs.rmSync(framesRoot, { recursive: true, force: true });
    },
  };
}
