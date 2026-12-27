/** Screenshot: the chat from the "chat" scene on a phone, inside a plain device frame. No pairing code or address. */
import { runStreakChat, streakScript } from '../lib/streak-chat.mjs';

// The phone's layout is 390×780 CSS pixels, captured at twice that density
const SCREEN = { width: 780, height: 1560 };

const frame = (png) => `<!doctype html>
<style>
  html, body { margin: 0; width: 1600px; height: 1000px; overflow: hidden; }
  body { display: grid; place-items: center; background: radial-gradient(circle at 50% 40%, #2a3350, #0d1020 75%); }
  .phone { padding: 14px; border-radius: 58px; background: #05060a; border: 2px solid #4a5270; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55); }
  img { display: block; width: 464px; height: 928px; border-radius: 44px; }
</style>
<div class="phone"><img alt="" src="data:image/png;base64,${png.toString('base64')}"></div>`;

export default {
  ...streakScript,
  async run({ app, openPage }) {
    await runStreakChat(app);
    const phone = await openPage({ ...SCREEN, zoom: 2, isMobile: true, hasTouch: true });
    await phone.page.getByText('Changed files').first().waitFor();
    await phone.page.waitForTimeout(1500);
    // The capture becomes an image below, so its text is checked here
    await phone.check('phone screen');
    const png = await phone.page.screenshot({ animations: 'disabled', caret: 'hide' });
    await phone.check('phone screen');

    const { page, screenshot } = await openPage();
    await page.setContent(frame(png), { waitUntil: 'load' });
    await page.locator('img').evaluate((img) => img.decode());
    await screenshot('phone');
  },
};
