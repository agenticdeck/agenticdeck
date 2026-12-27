/** A visible mouse pointer with natural movement, and human-like typing. */

/** Runs in the page before the app: headless browsers draw no pointer, so the rig draws its own. */
export function installPointer() {
  const add = () => {
    if (document.getElementById('media-rig-pointer')) return;
    const el = document.createElement('div');
    el.id = 'media-rig-pointer';
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;left:0;top:0;width:24px;height:24px;z-index:2147483647;pointer-events:none;display:none;will-change:transform';
    el.innerHTML =
      '<svg width="24" height="24" viewBox="0 0 24 24" style="display:block;transform-origin:4px 2px;transition:transform .09s;filter:drop-shadow(0 1px 2px rgba(0,0,0,.55))">' +
      '<path d="M4 2v17.2l4.5-4.2 2.9 6.6 2.9-1.3-2.9-6.4h6.2z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    document.documentElement.append(el);
    const arrow = el.firstChild;
    addEventListener('mousemove', (e) => (el.style.transform = `translate(${e.clientX - 4}px,${e.clientY - 2}px)`), true);
    addEventListener('mousedown', () => (arrow.style.transform = 'scale(.82)'), true);
    addEventListener('mouseup', () => (arrow.style.transform = ''), true);
  };
  if (document.documentElement) add();
  document.addEventListener('DOMContentLoaded', add);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

export function createPointer(page, size) {
  let at = { x: size.width * 0.62, y: size.height * 0.55 };
  const centre = async (target) => {
    const locator = typeof target === 'string' ? page.locator(target).first() : target;
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) throw new Error(`Nothing visible to point at: ${target}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const show = async (visible) => {
    await page.evaluate((v) => {
      const el = document.getElementById('media-rig-pointer');
      if (el) el.style.display = v ? 'block' : 'none';
    }, visible);
    if (visible) await page.mouse.move(at.x, at.y);
  };
  /** Moves along a slight curve; time depends on the distance unless `ms` is given. */
  const move = async (target, { ms } = {}) => {
    const to = typeof target?.x === 'number' ? target : await centre(target);
    const from = at;
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const total = ms ?? Math.min(950, 260 + distance * 0.75);
    const bend = Math.min(40, distance * 0.08);
    const start = Date.now();
    for (;;) {
      const t = Math.min(1, (Date.now() - start) / total);
      const k = ease(t);
      const arc = Math.sin(Math.PI * k) * bend;
      await page.mouse.move(from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k - arc);
      if (t >= 1) break;
      await sleep(12);
    }
    at = to;
  };
  const click = async (target, options) => {
    await move(target, options);
    await sleep(120);
    await page.mouse.down();
    await sleep(70);
    await page.mouse.up();
    await sleep(160);
  };
  /** Clicks the field (if given) and types at `cps` characters per second with a slightly uneven rhythm. */
  const type = async (target, text, { cps = 22 } = {}) => {
    if (target) await click(target);
    const base = 1000 / cps;
    const start = Date.now();
    let due = 0;
    for (let i = 0; i < text.length; i++) {
      // Shift+Enter: Enter alone would send the message
      if (text[i] === '\n') await page.keyboard.press('Shift+Enter');
      else await page.keyboard.type(text[i]);
      due += base * (0.7 + ((i * 7) % 5) * 0.12) + (/[.,:;]/.test(text[i]) ? base * 2 : 0);
      const ahead = due - (Date.now() - start);
      if (ahead > 0) await sleep(ahead);
    }
  };
  return { show, move, click, type };
}
