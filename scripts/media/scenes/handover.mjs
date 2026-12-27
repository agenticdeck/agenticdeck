/** Feature clip: the local model's chat moves to Claude Code, which finishes on the same branch and files. */
import { BRANCH, CHAT_TITLE, claudeTurn, LOCAL_MODELS, localTurn, PICKED_MODEL, PROMPT, REST, scrollToEnd, VIEW } from '../story/fuel-bar.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  speed: 1.3,
  localModels: LOCAL_MODELS,
  agents: { local: [{ ...localTurn, speed: 8 }], claude: [claudeTurn] },
  async run({ app, openPage }) {
    const workspace = await app.openProject();
    app.project.git('switch', '--quiet', '-c', BRANCH);
    const chat = await app.createChat(workspace, { title: CHAT_TITLE, backend: 'lmstudio', patch: { modelId: PICKED_MODEL } });
    // Off camera: the first half of the story, as the local-models clip shows it
    await app.sendPrompt(chat, PROMPT);
    await app.waitForIdle(chat);

    const { page, pointer, record } = await openPage(VIEW);
    await page.locator('#model-select').waitFor();
    await sleep(800);
    await scrollToEnd(page);
    await pointer.show(true);
    await pointer.move(REST, { ms: 1 });
    await record(
      'handover',
      async () => {
        await sleep(600);
        await pointer.click('.agent-menu-trigger');
        await sleep(500);
        await pointer.click('.agent-menu-option:has-text("Claude Code")');
        await sleep(1200);
        await pointer.click('.modal-footer button:has-text("Handover prompt")');
        await sleep(1400);
        await page.keyboard.press('Enter');
        await sleep(500);
        await app.waitForIdle(chat);
        await sleep(300);
        await scrollToEnd(page);
        await pointer.move(REST);
        await sleep(1400);
      },
      { master: true }
    );
  },
};
