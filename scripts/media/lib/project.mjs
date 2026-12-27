/** The fictional "star-courier" game: a git repo with a neutral identity and a local bare repo as origin. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RIG_DIR } from './env.mjs';

export const DEMO_IDENTITY = { name: 'Star Courier Team', email: 'team@star-courier.example' };

export function writeGitConfig(run) {
  const config = `[user]\n\tname = ${DEMO_IDENTITY.name}\n\temail = ${DEMO_IDENTITY.email}\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n`;
  fs.writeFileSync(path.join(run.home, '.gitconfig'), config);
}

/** `files` (path → content) are added to the template before the first commit. */
export function createProject(run, env, files = {}) {
  const dir = path.join(run.projects, 'star-courier');
  const origin = path.join(run.remotes, 'star-courier.git');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.cpSync(path.join(RIG_DIR, 'project', 'star-courier'), dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  git(run.remotes, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'Star Courier 0.3: ship, parcels and asteroids');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '--quiet', '-u', 'origin', 'main');
  return { dir, origin, git: (...args) => git(dir, ...args), originGit: (...args) => git(origin, ...args) };
}
