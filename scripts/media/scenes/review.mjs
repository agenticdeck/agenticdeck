/** Screenshot: per-hunk Accept / Reject, with some hunks already decided. */
import { runStreakChat, streakScript, widenSidebar } from '../lib/streak-chat.mjs';

export default {
  ...streakScript,
  async run({ app, openPage }) {
    await runStreakChat(app);
    const { page, screenshot } = await openPage({ zoom: 1.25 });
    await widenSidebar(page);
    const openReview = () => page.getByRole('button', { name: 'Review changes' }).click();
    const modal = page.locator('.change-review');
    const hunkButtons = (file, name) => modal.locator('.change-review-file', { hasText: file }).getByRole('button', { name, exact: true });
    await openReview();
    // Accept one hunk in two files and reject the on-screen counter
    await hunkButtons('src/main.js', 'Accept').first().click();
    await modal.getByRole('checkbox').check();
    await hunkButtons('src/parcels.js', 'Accept').first().click();
    await hunkButtons('src/main.js', 'Reject').last().click();
    await modal.getByText(/Pushed/).waitFor();
    // Reopened, so the push notice is gone; the decisions are kept
    await modal.getByRole('button', { name: 'Close' }).click();
    await openReview();
    await modal.getByRole('checkbox').check();
    // A small scroll so the bottom edge doesn't cut a line of code in half
    await modal.locator('.modal-content').evaluate((el) => (el.scrollTop = 12));
    await page.mouse.move(0, 0);
    await page.waitForTimeout(800);
    await screenshot('review');
  },
};
