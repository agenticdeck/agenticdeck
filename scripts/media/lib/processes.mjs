/** Starts and stops the rig's processes. Nothing without this run's marker is ever signalled. */
import fs from 'node:fs';
import { RUN_MARKER } from './env.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** PIDs whose environment carries this run's marker (Linux `/proc`), except the rig itself. */
export function findRunProcesses(runId, procDir = '/proc') {
  const needle = `${RUN_MARKER}=${runId}`;
  const pids = [];
  for (const name of fs.readdirSync(procDir)) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (/^State:\s+Z/m.test(fs.readFileSync(`${procDir}/${name}/status`, 'utf8'))) continue;
      const vars = fs.readFileSync(`${procDir}/${name}/environ`, 'utf8').split('\0');
      if (vars.includes(needle)) pids.push(Number(name));
    } catch {
      // Gone, or another user's process
    }
  }
  return pids;
}

const signal = (pid, name) => {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone
  }
};

/** Ends whatever the run still has open: SIGTERM first, SIGKILL after `graceMs`. Returns PIDs that survived. */
export async function stopRunProcesses(runId, graceMs = 5000) {
  for (const pid of findRunProcesses(runId)) signal(pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (findRunProcesses(runId).length > 0 && Date.now() < deadline) await sleep(100);
  for (const pid of findRunProcesses(runId)) signal(pid, 'SIGKILL');
  const killDeadline = Date.now() + 2000;
  while (findRunProcesses(runId).length > 0 && Date.now() < killDeadline) await sleep(50);
  return findRunProcesses(runId);
}
