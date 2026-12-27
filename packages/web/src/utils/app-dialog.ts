/**
 * In-app replacement for window.confirm / window.prompt. Never use the native ones: on Windows,
 * Electron can leave every text box unable to take keyboard input after a native dialog closes
 * (until the window is refocused), and it doesn't support window.prompt at all.
 * `components/AppDialogHost.tsx` shows the requests, one at a time.
 */
export interface AppDialogRequest {
  id: number;
  kind: 'confirm' | 'prompt';
  message: string;
  confirmLabel: string;
  danger: boolean;
  /** Confirm: true / false. Prompt: the text, or null when cancelled. */
  resolve: (value: boolean | string | null) => void;
}

let queue: readonly AppDialogRequest[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function update(next: readonly AppDialogRequest[]): void {
  queue = next;
  for (const listener of listeners) listener();
}

export function subscribeAppDialogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The dialog to show now, or null. */
export function currentAppDialog(): AppDialogRequest | null {
  return queue[0] ?? null;
}

/** Answers a dialog; a second answer to the same one is ignored. */
export function answerAppDialog(id: number, value: boolean | string | null): void {
  const request = queue.find((r) => r.id === id);
  if (!request) return;
  update(queue.filter((r) => r !== request));
  request.resolve(value);
}

export function confirmDialog(
  message: string,
  options: { confirmLabel?: string; danger?: boolean } = {}
): Promise<boolean> {
  return new Promise((resolve) => {
    update([
      ...queue,
      {
        id: nextId++,
        kind: 'confirm',
        message,
        confirmLabel: options.confirmLabel ?? 'OK',
        danger: options.danger ?? false,
        resolve: (value) => resolve(value === true),
      },
    ]);
  });
}

export function promptDialog(message: string, options: { confirmLabel?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    update([
      ...queue,
      {
        id: nextId++,
        kind: 'prompt',
        message,
        confirmLabel: options.confirmLabel ?? 'OK',
        danger: false,
        resolve: (value) => resolve(typeof value === 'string' ? value : null),
      },
    ]);
  });
}
