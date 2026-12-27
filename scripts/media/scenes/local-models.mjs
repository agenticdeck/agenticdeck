/** Feature clip: pick a local model, watch it answer and edit a file. The handover clip continues this chat. */
import { BRANCH, CHAT_TITLE, LOCAL_MODELS, localTurn, PICKED_MODEL, PROMPT, REST, scrollToEnd, VIEW } from '../story/fuel-bar.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  speed: 0.8,
  localModels: LOCAL_MODELS,
  agents: { local: [localTurn] },
  async run({ app, openPage }) {
    const workspace = await app.openProject();
    app.project.git('switch', '--quiet', '-c', BRANCH);
    const chat = await app.createChat(workspace, { title: CHAT_TITLE, backend: 'claude-code' });
    const { page, pointer, record } = await openPage(VIEW);
    await page.locator('.agent-menu-trigger').waitFor();
    await sleep(800);
    await pointer.show(true);
    await record(
      'local-models',
      async () => {
        await sleep(500);
        await pointer.click('.agent-menu-trigger');
        await sleep(600);
        await pointer.click('.agent-menu-option:has-text("Local Model")');
        await page.locator('#model-select').waitFor();
        await sleep(500);
        await pointer.move('#model-select');
        await page.selectOption('#model-select', PICKED_MODEL);
        await sleep(900);
        await pointer.type('#chat-composer', PROMPT, { cps: 40 });
        await sleep(300);
        await page.keyboard.press('Enter');
        await sleep(500);
        await app.waitForIdle(chat);
        await sleep(300);
        await scrollToEnd(page);
        await pointer.move(REST);
        await sleep(1500);
      },
      { master: true }
    );
  },
};
