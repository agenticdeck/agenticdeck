/** Turns timed frames into an H.264 yuv420p MP4 with a poster image. */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function exportMp4({ frames, outFile, masterFile, posterFile, width, height, fps, posterAt, env }) {
  if (frames.length < 2) throw new Error('The recording has fewer than two frames.');
  const seq = await linkSequence(frames, fps);
  // The frames are full-range BT.601 JPEG; browsers expect limited-range BT.709. Without accurate rounding dark greys shift
  const filter = `scale=${width}:${height}:flags=lanczos+accurate_rnd+full_chroma_int:in_color_matrix=bt601:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709`;
  const encode = (file, preset, crf) =>
    run(
      'ffmpeg',
      [
        '-y', '-v', 'error', '-framerate', String(fps), '-i', path.join(seq, '%06d.jpg'), '-vf', filter,
        '-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-profile:v', 'high',
        '-movflags', '+faststart', '-an', file,
      ],
      { env, maxBuffer: 8 * 1024 * 1024 }
    );
  await encode(outFile, 'medium', 20);
  // Near-lossless copy for later editing, so re-encoding the web file isn't needed
  if (masterFile) await encode(masterFile, 'slow', 10);
  const info = await probe(outFile, env);
  // The captured frame itself: sharper than one taken back out of the video
  const at = frames[0].at + (posterAt === undefined ? Infinity : posterAt * 1000);
  await fs.copyFile((frames.findLast((f) => f.at <= at) ?? frames[0]).file, posterFile);
  return info;
}

/** Recompresses a PNG without changing its pixels, and keeps the result only if it is smaller. */
export async function optimisePng(file, env) {
  const packed = `${file}.packed.png`;
  await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-compression_level', '9', '-pred', 'mixed', packed], { env });
  if ((await fs.stat(packed)).size < (await fs.stat(file)).size) await fs.rename(packed, file);
  else await fs.rm(packed);
}

/**
 * One link per output frame, each to the latest capture at that moment, so still moments keep their real length.
 * (ffmpeg's concat demuxer plays unevenly timed stills several percent too slowly.)
 */
async function linkSequence(frames, fps) {
  const dir = await fs.mkdtemp(path.join(path.dirname(frames[0].file), 'seq-'));
  const total = Math.max(2, Math.round(((frames.at(-1).at - frames[0].at) / 1000) * fps));
  for (let n = 0, i = 0; n < total; n++) {
    const at = frames[0].at + (n * 1000) / fps;
    while (i + 1 < frames.length && frames[i + 1].at <= at) i++;
    await fs.symlink(path.resolve(frames[i].file), path.join(dir, `${String(n).padStart(6, '0')}.jpg`));
  }
  return dir;
}

/** Shortens the `{ from, to, factor }` spans (which don't overlap) by their factor. */
export function retime(frames, spans) {
  const saved = (at) => spans.reduce((sum, s) => sum + Math.max(0, Math.min(at, s.to) - s.from) * (1 - 1 / s.factor), 0);
  return frames.map((f) => ({ ...f, at: f.at - saved(f.at) }));
}

export async function probe(file, env) {
  const { stdout } = await run(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,width,height,r_frame_rate:format=duration', '-of', 'json', file],
    { env }
  );
  const { streams, format } = JSON.parse(stdout);
  const [s] = streams;
  return { codec: s.codec_name, pixFmt: s.pix_fmt, width: s.width, height: s.height, fps: s.r_frame_rate, duration: Number(format.duration) };
}

/** Width and height from a JPEG's frame header. */
export function jpegSize(buffer) {
  for (let i = 2; i < buffer.length; i += 2 + buffer.readUInt16BE(i + 2)) {
    const marker = buffer[i + 1];
    if (marker >= 0xc0 && marker <= 0xc2) return { width: buffer.readUInt16BE(i + 7), height: buffer.readUInt16BE(i + 5) };
  }
  throw new Error('Not a JPEG.');
}

/** Width and height from a PNG header. */
export function pngSize(buffer) {
  if (buffer.toString('latin1', 1, 4) !== 'PNG') throw new Error('Not a PNG.');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
