/** "Test in browser" on a running dev process: picks the preview URL and builds the testing prompt. */

/** Name the one-click setup gives the Playwright MCP server (matches core's PLAYWRIGHT_MCP_NAME). */
export const PLAYWRIGHT_SERVER_NAME = 'playwright';

/**
 * URL to test: the one typed in the preview bar (when it belongs to this process), else the one the
 * process printed. Wildcard hosts (`0.0.0.0`, `[::]`) become `localhost` so a browser can open them.
 */
export function browserTestUrl(detectedUrl: string | null | undefined, typedUrl?: string | null): string | null {
  for (const raw of [typedUrl, detectedUrl]) {
    const value = raw?.trim();
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]' || url.hostname === '::') url.hostname = 'localhost';
    return url.toString();
  }
  return null;
}

export function buildBrowserTestPrompt(opts: { url: string; command?: string; hasPlaywright: boolean }): string {
  const lines = [
    `Test the running app in a browser: ${opts.url}${opts.command ? ` (dev server: \`${opts.command}\`)` : ''}.`,
    '',
    'Use the Playwright MCP browser tools (browser_navigate, browser_snapshot, browser_click, browser_type, browser_take_screenshot, browser_console_messages):',
    `1. Open ${opts.url} and take a screenshot.`,
    '2. Find the main flows from the page and the code (navigation, forms, buttons, the core feature) and try each one like a user would, including empty and invalid input.',
    '3. Take a screenshot of each important screen and of every problem you find.',
    '4. Check the browser console and failed network requests for errors.',
    '',
    'Then report: what you tried, what worked, and a list of bugs (steps to reproduce, expected vs. actual, screenshot, likely cause in the code). Don\'t change any code yet; I\'ll pick what to fix.',
  ];
  if (!opts.hasPlaywright) {
    lines.push(
      '',
      'If you have no browser tools, say so and tell me to run "Quick Setup Browser Testing (Playwright)" in the MCP panel.'
    );
  }
  return lines.join('\n');
}
