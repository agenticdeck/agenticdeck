/** Shown inside the app window while the daemon starts, so opening the app gives instant feedback. */
const STARTING_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'" />
<title>AgenticDeck</title>
<style>
  html, body { height: 100%; margin: 0; }
  body {
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px;
    background: #101114; color: #eaecf0; font: 14px "Segoe UI", system-ui, sans-serif; user-select: none;
  }
  .spinner {
    width: 26px; height: 26px; border-radius: 50%;
    border: 2px solid #262930; border-top-color: #eaecf0; animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body><div class="spinner"></div><div role="status">Starting AgenticDeck…</div></body>
</html>`;

export const STARTING_PAGE_URL = `data:text/html;charset=utf-8,${encodeURIComponent(STARTING_HTML)}`;

interface StartingWindow {
  once(event: 'ready-to-show', listener: () => void): unknown;
  once(event: 'closed', listener: () => void): unknown;
}

/**
 * Resolves once the window can be shown. Starting the daemon blocks the main process,
 * so it waits for this first. Never waits longer than `timeoutMs`.
 */
export function windowPainted(win: StartingWindow, timeoutMs = 1500): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    win.once('ready-to-show', done);
    win.once('closed', done);
  });
}
