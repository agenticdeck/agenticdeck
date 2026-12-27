import fs from 'node:fs/promises';

/** Selected metadata from a GGUF model file header. */
export interface GgufMetadata {
  architecture?: string;
  name?: string;
  sizeLabel?: string;
  /** llama.cpp file type id (quantization) */
  fileType?: number;
  contextLength?: number;
  blockCount?: number;
  /** Mixture-of-Experts models only: experts per layer (0 or missing = dense) */
  expertCount?: number;
  /** Layers of built-in Multi-Token Prediction heads (`{arch}.nextn_predict_layers`) */
  nextnLayers?: number;
  /** The file holds MTP head tensors; only looked up when needed (MTP models and extra shards) */
  hasNextnTensors?: boolean;
  /** Memory the context takes per token (16-bit keys and values); undefined when the header doesn't tell */
  contextBytesPerToken?: number;
  hasChatTemplate: boolean;
  /** The chat template understands `enable_thinking` (Qwen3 / Gemma-style thinking toggle) */
  templateSupportsThinkingToggle: boolean;
}

/** llama.cpp `general.file_type` ids → human labels (most common ones). */
const FILE_TYPES: Record<number, string> = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1', 10: 'Q2_K',
  11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 14: 'Q4_K_S', 15: 'Q4_K_M', 16: 'Q5_K_S',
  17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S', 22: 'IQ3_XS',
  23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M', 28: 'IQ2_S',
  29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16', 36: 'TQ1_0', 37: 'TQ2_0', 38: 'MXFP4',
};

export function ggufFileTypeLabel(fileType?: number): string | undefined {
  return fileType === undefined ? undefined : FILE_TYPES[fileType];
}

const MAX_HEADER_BYTES = 96 * 1024 * 1024;

/** Buffered sequential reader over a file handle. */
class Reader {
  private buf = Buffer.alloc(0);
  private pos = 0; // position inside buf
  private filePos = 0; // file offset of buf[0] + buf.length
  constructor(private fh: fs.FileHandle) {}

  get offset(): number {
    return this.filePos - (this.buf.length - this.pos);
  }

  private async ensure(n: number): Promise<void> {
    if (this.buf.length - this.pos >= n) return;
    if (this.offset + n > MAX_HEADER_BYTES) throw new Error('GGUF header too large');
    const rest = this.buf.subarray(this.pos);
    const chunk = Buffer.alloc(Math.max(n - rest.length, 1 << 20));
    const { bytesRead } = await this.fh.read(chunk, 0, chunk.length, this.filePos);
    this.filePos += bytesRead;
    this.buf = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
    this.pos = 0;
    if (this.buf.length < n) throw new Error('Unexpected end of GGUF file');
  }

  async u32(): Promise<number> {
    await this.ensure(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  async u64(): Promise<number> {
    await this.ensure(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return Number(v);
  }

  async bytes(n: number): Promise<Buffer> {
    await this.ensure(n);
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }

  async skip(n: number): Promise<void> {
    await this.ensure(n);
    this.pos += n;
  }

  async str(): Promise<string> {
    const len = await this.u64();
    return (await this.bytes(len)).toString('utf8');
  }
}

const SCALAR_SIZES: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

async function readScalar(r: Reader, type: number): Promise<number | boolean | string> {
  switch (type) {
    case 0: return (await r.bytes(1)).readUInt8(0);
    case 1: return (await r.bytes(1)).readInt8(0);
    case 2: return (await r.bytes(2)).readUInt16LE(0);
    case 3: return (await r.bytes(2)).readInt16LE(0);
    case 4: return r.u32();
    case 5: return (await r.bytes(4)).readInt32LE(0);
    case 6: return (await r.bytes(4)).readFloatLE(0);
    case 7: return (await r.bytes(1)).readUInt8(0) !== 0;
    case 8: return r.str();
    case 10: return r.u64();
    case 11: return Number((await r.bytes(8)).readBigInt64LE(0));
    case 12: return (await r.bytes(8)).readDoubleLE(0);
    default: throw new Error(`Unknown GGUF value type ${type}`);
  }
}

/** Tensor names follow the key/value pairs; the MTP heads are `blk.N.nextn.*`. */
async function findNextnTensor(r: Reader, tensorCount: number): Promise<boolean> {
  for (let i = 0; i < tensorCount; i++) {
    if (/^blk\.\d+\.nextn\./.test(await r.str())) return true;
    const dims = await r.u32();
    await r.skip(dims * 8 + 4 + 8); // shape, type, offset
  }
  return false;
}

/**
 * Keys and values of every attention layer at 16 bits. Layers with a cheaper context (sliding
 * window) count in full, so this can be too high but not too low.
 */
function contextBytesPerToken(arch: string, kv: Map<string, unknown>, headsPerLayer?: number[]): number | undefined {
  const num = (k: string) => {
    const v = kv.get(`${arch}.${k}`);
    return typeof v === 'number' && v > 0 ? v : undefined;
  };
  const layers = num('block_count');
  const heads = num('attention.head_count');
  const embedding = num('embedding_length');
  // Compressed (MLA) attention stores something else
  if (!layers || num('attention.key_length_mla')) return undefined;
  const perHead = embedding && heads ? embedding / heads : undefined;
  const key = num('attention.key_length') ?? perHead;
  const value = num('attention.value_length') ?? perHead;
  if (!key || !value) return undefined;
  const kvHeads = num('attention.head_count_kv') ?? heads;
  // Hybrid models (Qwen3.5) only have full attention in every Nth layer
  const attentionLayers = Math.ceil(layers / (num('full_attention_interval') ?? 1));
  const totalHeads = headsPerLayer?.reduce((a, b) => a + b, 0) ?? (kvHeads ? kvHeads * attentionLayers : 0);
  return totalHeads > 0 ? totalHeads * (key + value) * 2 : undefined;
}

/** Reads the GGUF key/value header (arrays such as the tokenizer vocabulary are skipped). */
export async function readGgufMetadata(filePath: string): Promise<GgufMetadata> {
  const fh = await fs.open(filePath, 'r');
  try {
    const r = new Reader(fh);
    const magic = (await r.bytes(4)).toString('latin1');
    if (magic !== 'GGUF') throw new Error('Not a GGUF file');
    const version = await r.u32();
    if (version < 2) throw new Error(`Unsupported GGUF version ${version}`);
    const tensorCount = await r.u64();
    const kvCount = await r.u64();

    const kv = new Map<string, number | boolean | string>();
    let headsPerLayer: number[] | undefined;
    for (let i = 0; i < kvCount; i++) {
      const key = await r.str();
      const type = await r.u32();
      if (type === 9) {
        const elemType = await r.u32();
        const count = await r.u64();
        if (key.endsWith('.attention.head_count_kv') && elemType !== 8 && count <= 4096) {
          headsPerLayer = [];
          for (let j = 0; j < count; j++) headsPerLayer.push(Number(await readScalar(r, elemType)));
        } else if (elemType === 8) {
          for (let j = 0; j < count; j++) await r.skip(await r.u64());
        } else {
          const size = SCALAR_SIZES[elemType];
          if (!size) throw new Error(`Unsupported GGUF array type ${elemType}`);
          await r.skip(size * count);
        }
        continue;
      }
      kv.set(key, await readScalar(r, type));
    }

    const arch = typeof kv.get('general.architecture') === 'string' ? String(kv.get('general.architecture')) : undefined;
    const num = (k: string) => (typeof kv.get(k) === 'number' ? (kv.get(k) as number) : undefined);
    const template = typeof kv.get('tokenizer.chat_template') === 'string' ? String(kv.get('tokenizer.chat_template')) : '';
    const nextnLayers = arch ? num(`${arch}.nextn_predict_layers`) : undefined;
    // Later shards of a split model carry no architecture, only their tensors
    const hasNextnTensors =
      !arch || (nextnLayers ?? 0) > 0 ? await findNextnTensor(r, tensorCount).catch(() => false) : undefined;
    return {
      architecture: arch,
      nextnLayers,
      hasNextnTensors,
      name: typeof kv.get('general.name') === 'string' ? String(kv.get('general.name')) : undefined,
      sizeLabel: typeof kv.get('general.size_label') === 'string' ? String(kv.get('general.size_label')) : undefined,
      fileType: num('general.file_type'),
      contextLength: arch ? num(`${arch}.context_length`) : undefined,
      blockCount: arch ? num(`${arch}.block_count`) : undefined,
      expertCount: arch ? num(`${arch}.expert_count`) : undefined,
      contextBytesPerToken: arch ? contextBytesPerToken(arch, kv, headsPerLayer) : undefined,
      hasChatTemplate: template.length > 0,
      templateSupportsThinkingToggle: /enable_thinking/.test(template),
    };
  } finally {
    await fh.close();
  }
}
