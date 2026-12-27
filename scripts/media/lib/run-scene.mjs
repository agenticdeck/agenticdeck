/** Runs one scene from a fresh temp folder to its files in the output folder, then cleans up. */
import fs from 'node:fs';
import path from 'node:path';
import { startApp } from './app.mjs';
import { createRunDirs, MASTERS_DIR, OUT_DIR } from './env.mjs';
import { privacyTerms, realIdentity } from './privacy.mjs';
import { stopRunProcesses } from './processes.mjs';
import { openStudio } from './studio.mjs';

export async function runScene(name, scene, { keep = false, log = console.log } = {}) {
  const run = createRunDirs();
  const terms = privacyTerms(realIdentity());
  // The landing page shows no folder paths, not even temporary ones
  if (!scene.allowRunPath) terms.push({ kind: 'run folder', value: run.root, visibleOnly: true });
  const cleanups = [];
  let cleaning = null;
  const cleanUp = () =>
    (cleaning ??= (async () => {
      for (const step of cleanups.reverse()) await step().catch((err) => log(`  clean-up: ${err.message}`));
      const left = await stopRunProcesses(run.id);
      if (keep) log(`  run folder kept: ${run.root}`);
      else fs.rmSync(run.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return left;
    })());
  const onSignal = (signal) => {
    log(`${signal}: stopping the rig...`);
    void cleanUp().then(() => process.exit(130));
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, onSignal);

  let error = null;
  let outputs = [];
  try {
    const app = await startApp(run, scene);
    cleanups.push(() => app.close());
    log(`  app: ${app.url}  run folder: ${run.root}`);
    let studio = null;
    const lazyStudio = async () => {
      if (!studio) {
        studio = await openStudio({ app, run, env: app.env, terms, sceneName: name });
        cleanups.push(() => studio.close());
      }
      return studio;
    };
    await scene.run({ app, log: (msg) => log(`  ${msg}`), openPage: async (options) => (await lazyStudio()).openPage(options) });
    // Only a scene that passed every check reaches the output folder
    outputs = studio?.outputs ?? [];
    const outDir = path.join(OUT_DIR, name);
    if (outputs.length > 0) {
      fs.rmSync(outDir, { recursive: true, force: true });
      fs.mkdirSync(outDir, { recursive: true });
      for (const o of outputs) {
        o.path = o.masterAs ? path.join(MASTERS_DIR, o.masterAs) : path.join(outDir, o.file);
        fs.mkdirSync(path.dirname(o.path), { recursive: true });
        fs.copyFileSync(path.join(run.staging, o.file), o.path);
      }
    }
  } catch (err) {
    error = err;
    const logFile = path.join(run.root, 'daemon.log');
    if (fs.existsSync(logFile)) {
      const kept = path.join(OUT_DIR, `${name}-daemon.log`);
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.copyFileSync(logFile, kept);
      log(`  daemon log: ${kept}`);
    }
  }
  const left = await cleanUp();
  if (left.length > 0) error ??= new Error(`Rig processes still running: ${left.join(', ')}`);
  if (error) throw error;
  return outputs;
}
