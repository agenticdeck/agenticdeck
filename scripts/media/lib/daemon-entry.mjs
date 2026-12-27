/** Runs this checkout's built daemon and web UI. Ends with the rig, even if the rig is killed. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_DIR } from './env.mjs';

const { startDaemon } = await import(pathToFileURL(path.join(REPO_DIR, 'packages/daemon/dist/index.js')).href);
// No GitHub login or CLI update checks: neither belongs in a recording
const daemon = await startDaemon({ port: Number(process.env.LOCAL_CODE_PORT), webDistDir: path.join(REPO_DIR, 'packages/web/dist') });

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 4000).unref();
  await daemon.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.stdin.on('end', stop).on('error', stop).resume();
console.log(`READY ${daemon.url}`);
