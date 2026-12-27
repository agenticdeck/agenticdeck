/** Screenshot: a finished turn with its plan and changed files. */
import { runStreakChat, streakScript, widenSidebar } from '../lib/streak-chat.mjs';

export default {
  ...streakScript,
  async run({ app, openPage }) {
    await runStreakChat(app);
    const { page, screenshot } = await openPage({ zoom: 1.25 });
    await widenSidebar(page);
    await page.getByText('Changed files').first().waitFor();
    await page.waitForTimeout(1500);
    await screenshot('chat');
  },
};
