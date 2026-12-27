/**
 * Not a recording: checks Always push and a parallel job chain against the local bare origin, with all three
 * stand-in agents (Claude and Codex in parallel worktrees, then the local model).
 */
import assert from 'node:assert/strict';

const jobSteps = (file, content, say) => [
  { plan: [`Write ${file}`, 'Check it'] },
  { write: file, content },
  { plan: [`Write ${file}`, 'Check it'], done: 2 },
  { wait: 1500 },
  { say: `${say}\n\nJOB DONE` },
];

export default {
  speed: 4,
  agents: {
    claude: [
      { match: 'pilot log', steps: [{ write: 'docs/log.md', content: '# Pilot log\n' }, { say: 'The log is ready.' }] },
      { match: 'Build the radar', steps: jobSteps('src/radar.js', 'export const RANGE = 240;\n', 'The radar is in place.') },
    ],
    codex: [{ match: 'Build the shop', steps: jobSteps('src/shop.js', "export const ITEMS = ['fuel', 'shield'];\n", 'The shop is in place.') }],
    local: [
      {
        match: 'Connect radar and shop',
        steps: [
          { think: 'Both parts are merged, so one module can use them.' },
          { write: 'src/hud.js', content: "import { RANGE } from './radar.js';\nimport { ITEMS } from './shop.js';\n\nexport const HUD = { RANGE, ITEMS };\n" },
          { run: `node -e "import('./src/hud.js').then((m) => console.log(m.HUD.RANGE))"` },
          { say: 'Connected.\n\nJOB DONE' },
        ],
      },
    ],
  },

  async run({ app, log }) {
    const { git, originGit } = app.project;
    const workspace = await app.openProject({ autoPush: true });
    assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'work');

    const chat = await app.createChat(workspace, { title: 'Pilot log' });
    const { turnId } = await app.sendPrompt(chat, 'Start a pilot log');
    await app.waitForPush(turnId);
    assert.equal(originGit('show', 'work:docs/log.md'), '# Pilot log');
    log('Always push: the turn was committed and pushed to origin/work.');

    const job = (id, title, prompt, extra) => ({ id, title, prompt, approvalMode: 'auto-all', dependsOn: [], ...extra });
    const { chain } = await app.api('POST', '/api/job-chains', {
      workspaceId: workspace.id,
      sourceSessionId: chat.id,
      title: 'Radar and shop',
      allowParallel: true,
      maxParallel: 2,
      jobs: [
        job('radar', 'Radar', 'Build the radar', { backend: 'claude-code' }),
        job('shop', 'Shop', 'Build the shop', { backend: 'codex' }),
        job('hud', 'HUD', 'Connect radar and shop', { backend: 'lmstudio', modelId: app.localModel, dependsOn: ['radar', 'shop'] }),
      ],
    });
    let together = false;
    const done = await app.waitFor('the job chain', async () => {
      const { chain: c } = await app.api('GET', `/api/job-chains/${chain.id}`);
      together ||= c.jobs.filter((j) => j.status === 'running' && j.worktreeBranch).length === 2;
      if (c.status === 'paused') throw new Error(`The chain paused: ${c.pauseReason} ${c.pauseMessage ?? ''} ${JSON.stringify(c.jobs.map((j) => [j.title, j.status, j.message]))}`);
      return c.status === 'done' ? c : null;
    });
    assert.deepEqual(done.jobs.map((j) => j.status), ['done', 'done', 'done']);
    assert.ok(together, 'Radar and Shop never ran at the same time in worktrees');
    assert.match(originGit('show', 'work:src/hud.js'), /radar\.js/);
    assert.match(originGit('show', 'work:src/shop.js'), /ITEMS/);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('rev-parse', 'HEAD'), originGit('rev-parse', 'work'));
    assert.equal(git('worktree', 'list').split('\n').length, 1);
    log('Parallel job chain: two jobs in worktrees, merged and pushed, then the third job on top.');
    log(`Commit authors: ${[...new Set(originGit('log', 'work', '--format=%an <%ae>').split('\n'))].join(', ')}`);
  },
};
