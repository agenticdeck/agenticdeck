/** Embeds texts, one vector each, in order. */
export type Embedder = (texts: string[], signal?: AbortSignal) => Promise<Float32Array[]>;

/** The small embedding model offered in Settings (run on the CPU by its own llama-server). */
export const EMBEDDING_MODEL = {
  id: 'nomic-embed-text-v1.5.Q8_0',
  name: 'Nomic Embed Text v1.5 (Q8_0)',
  fileName: 'nomic-embed-text-v1.5.Q8_0.gguf',
  url: 'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/main/nomic-embed-text-v1.5.Q8_0.gguf',
  sizeBytes: 146_146_432,
  sha256: '3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7',
  /** Task prefixes this model was trained with */
  documentPrefix: 'search_document: ',
  queryPrefix: 'search_query: ',
} as const;

/** Client of an OpenAI-compatible `/v1/embeddings` endpoint. Vectors come back normalized. */
export function createEmbedder(baseUrl: string, model: string): Embedder {
  const url = `${baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/embeddings`;
  return async (texts, signal) => {
    const timeout = AbortSignal.timeout(120_000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new EmbeddingError(`Embedding request failed (HTTP ${res.status}). ${detail}`.trim(), res.status);
    }
    const body = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
    const data = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== texts.length || data.some((d) => !d.embedding?.length)) {
      throw new Error('The embedding server returned an unexpected answer.');
    }
    return data.map((d) => normalize(Float32Array.from(d.embedding!)));
  };
}

export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

export function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const length = Math.sqrt(sum);
  if (length > 0) for (let i = 0; i < vector.length; i++) vector[i] /= length;
  return vector;
}
