#!/usr/bin/env node
/** Cuts the landing page's hero video from the masters: `node scripts/media/edit-hero.mjs`. See scripts/media/README.md. */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MASTERS_DIR, OUT_DIR } from './lib/env.mjs';
import { probe } from './lib/ffmpeg.mjs';

const run = promisify(execFile);

/** The edit, in order. `from` and `to` are seconds in the master; look at them again after recording a clip anew. */
export const SHOTS = [
  { clip: 'local-models', from: 0.8, to: 4.4, caption: 'Pick a local model for the chat' },
  { clip: 'local-models', from: 5.2, to: 16, caption: 'It reads and edits your code, with no quota to watch' },
  { clip: 'handover', from: 0.7, to: 6, caption: 'Switch to another agent in the same chat' },
  { clip: 'handover', from: 6, to: 16, caption: 'It carries on from where the last one stopped' },
  { clip: 'job-chain-wide', from: 1.2, to: 6.8, caption: 'Turn a plan into a job chain' },
  { clip: 'job-chain-wide', from: 6.8, to: 12, caption: 'Independent jobs run at the same time' },
  { clip: 'job-chain-wide', from: 15.2, to: 18, caption: 'Independent jobs run at the same time' },
  { clip: 'job-chain-wide', from: 21.4, to: 29, caption: 'Their work is merged, then the next job builds on it' },
];
export const MAX_BYTES = 8 * 1024 * 1024;
/** Seconds into the edit: the local model's finished change. */
const POSTER_AT = 14.2;
const FPS = 30;
/** Picture size and position on the 1920×1080 canvas. Captions go above it: there they cover neither the app nor sit under the player's controls. */
const VIEW = { width: 1728, height: 972, x: 96, y: 88 };
/** Fixed, so captions with and without tall or hanging letters sit on the same line. */
const BASELINE = 60;

export const duration = (shots) => shots.reduce((sum, s) => sum + s.to - s.from, 0);

/** One filter graph: every shot scaled, framed and captioned, then joined with plain cuts. `captionFiles[i]` belongs to shot i. */
export function filterGraph(shots, captionFiles) {
  const { width, height, x, y } = VIEW;
  const parts = shots.map((_, i) => {
    const caption = `drawtext=font='Inter,Noto Sans,sans-serif':textfile='${captionFiles[i]}':expansion=none:fontsize=42:fontcolor=0xeaecf0:x=(w-text_w)/2:y=${BASELINE}-max_glyph_a`;
    return `[${i}:v]fps=${FPS},scale=${width}:${height}:flags=lanczos,pad=1920:1080:${x}:${y}:color=0x101217,drawbox=x=${x - 2}:y=${y - 2}:w=${width + 4}:h=${height + 4}:color=0x33363d:t=2,${caption},setsar=1[s${i}]`;
  });
  return `${parts.join(';')};${shots.map((_, i) => `[s${i}]`).join('')}concat=n=${shots.length}:v=1,format=yuv420p[v]`;
}

async function main() {
  for (const clip of new Set(SHOTS.map((s) => s.clip))) {
    const file = path.join(MASTERS_DIR, `${clip}.mp4`);
    const info = await probe(file).catch(() => {
      throw new Error(`Missing ${file}. Run: node scripts/media/run.mjs ${clip}`);
    });
    const end = Math.max(...SHOTS.filter((s) => s.clip === clip).map((s) => s.to));
    if (end > info.duration) throw new Error(`${clip} is ${info.duration.toFixed(1)} s long, but a shot ends at ${end} s.`);
  }
  const outDir = path.join(OUT_DIR, 'hero-video');
  await fs.mkdir(outDir, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(outDir, 'tmp-'));
  try {
    const captions = await Promise.all(
      SHOTS.map(async (s, i) => {
        const file = path.join(tmp, `${i}.txt`);
        await fs.writeFile(file, s.caption);
        return file;
      })
    );
    const video = path.join(tmp, 'hero-video.mp4');
    const poster = path.join(tmp, 'hero-video-poster.jpg');
    const inputs = SHOTS.flatMap((s) => ['-ss', String(s.from), '-t', String(s.to - s.from), '-i', path.join(MASTERS_DIR, `${s.clip}.mp4`)]);
    await run('ffmpeg', [
      '-y', '-v', 'error', ...inputs, '-filter_complex', filterGraph(SHOTS, captions), '-map', '[v]', '-an',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-profile:v', 'high', '-movflags', '+faststart',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', video,
    ]);
    await run('ffmpeg', ['-y', '-v', 'error', '-ss', String(POSTER_AT), '-i', video, '-frames:v', '1', '-q:v', '3', poster]);
    const { size } = await fs.stat(video);
    if (size > MAX_BYTES) throw new Error(`The video is ${(size / 1024 / 1024).toFixed(1)} MB; the limit is 8 MB.`);
    for (const file of [video, poster]) await fs.rename(file, path.join(outDir, path.basename(file)));
    const info = await probe(path.join(outDir, 'hero-video.mp4'));
    console.log(`${outDir}/hero-video.mp4 (${info.width}×${info.height}, ${info.duration.toFixed(1)} s, ${(size / 1024 / 1024).toFixed(2)} MB)`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
