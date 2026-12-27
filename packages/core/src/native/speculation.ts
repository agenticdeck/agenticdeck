/**
 * Speculative decoding without a separate draft model (upstream `docs/speculative.md`):
 * `ngram-mod` drafts from text already in the context, `draft-mtp` uses the MTP heads
 * stored inside the model's own GGUF.
 */
export type SpeculationMode = 'off' | 'ngram' | 'mtp';

export const SPEC_TYPE_FLAG = '--spec-type';

export const SPEC_TYPES: Record<Exclude<SpeculationMode, 'off'>, string> = {
  ngram: 'ngram-mod',
  mtp: 'draft-mtp',
};

/** The user's extra arguments already set up speculative decoding, so the setting is skipped. */
export function controlsSpeculation(extraArgs: string[]): boolean {
  return extraArgs.some((arg) => arg.startsWith('--spec-'));
}

/** Modes this model can use (`off` first). Needs an engine that knows `--spec-type`. */
export function speculationModes(model: { mtpHeads?: boolean }): SpeculationMode[] {
  return model.mtpHeads ? ['off', 'ngram', 'mtp'] : ['off', 'ngram'];
}

/**
 * The same small edit for every option in "Compare speed": the answer repeats most
 * of the input, like a typical code edit.
 */
export const SPEED_TEST_PROMPT = `Edit the TypeScript file below: make \`addItem\` throw an Error when the quantity is zero or negative. Reply with the whole updated file and nothing else.

export interface CartItem {
  id: string;
  name: string;
  price: number;
  quantity: number;
}

export class Cart {
  private items = new Map<string, CartItem>();

  addItem(id: string, name: string, price: number, quantity: number): void {
    const existing = this.items.get(id);
    if (existing) {
      existing.quantity += quantity;
      return;
    }
    this.items.set(id, { id, name, price, quantity });
  }

  removeItem(id: string): boolean {
    return this.items.delete(id);
  }

  getItem(id: string): CartItem | undefined {
    return this.items.get(id);
  }

  listItems(): CartItem[] {
    return [...this.items.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  total(): number {
    let sum = 0;
    for (const item of this.items.values()) {
      sum += item.price * item.quantity;
    }
    return Math.round(sum * 100) / 100;
  }

  clear(): void {
    this.items.clear();
  }
}
`;
