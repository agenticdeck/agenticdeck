/** One recording at a time: `run.mjs` starts itself again under `flock(1)`, which frees the lock when it exits. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BUSY = 75;

function runLocked(lockFile, flockArgs, command, env) {
  return new Promise((resolve, reject) => {
    // --no-fork: flock becomes the command, so signals reach it directly
    const child = spawn('flock', ['--no-fork', '-E', String(BUSY), ...flockArgs, lockFile, ...command], { stdio: 'inherit', env });
    const forward = (name) => child.kill(name);
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const s of signals) process.on(s, forward);
    child.on('error', reject);
    child.on('exit', (code, sig) => {
      for (const s of signals) process.off(s, forward);
      resolve(sig ? 1 : (code ?? 1));
    });
  });
}

/** Runs `command` holding the lock; waits up to `waitSeconds` for another recording. Returns the exit code. */
export async function withFlock(lockFile, command, { waitSeconds = 900, env = process.env, log = console.log } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const code = await runLocked(lockFile, ['-n'], command, env);
  if (code !== BUSY) return code;
  if (waitSeconds > 0) {
    log(`Another scene is recording. Waiting up to ${waitSeconds} s for it to finish...`);
    const waited = await runLocked(lockFile, ['-w', String(waitSeconds)], command, env);
    if (waited !== BUSY) return waited;
  }
  log('Another scene is still recording; nothing was started.');
  return BUSY;
}
