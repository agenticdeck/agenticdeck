/**
 * Sidebar group path copy: true when `start` → `end` moved far enough to count as a drag,
 * so the click that ends it doesn't copy.
 */
export function isPointerMove(start: { x: number; y: number }, end: { clientX: number; clientY: number }, slop = 4): boolean {
  return Math.abs(end.clientX - start.x) > slop || Math.abs(end.clientY - start.y) > slop;
}

/** Copies text; falls back to a hidden textarea where the Clipboard API is missing (plain-HTTP phone remote). */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back below
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
