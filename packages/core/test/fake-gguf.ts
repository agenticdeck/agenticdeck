import fs from 'node:fs/promises';
import path from 'node:path';

/** Writes a tiny valid GGUF header with the given string / u32 keys and, optionally, tensor names. */
export async function writeFakeGguf(file: string, kv: Record<string, string | number>, tensors: string[] = []): Promise<void> {
  const parts: Buffer[] = [];
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const u64 = (n: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  parts.push(Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(Object.keys(kv).length + 1));
  // a string array (like the tokenizer vocab) that the reader must skip
  parts.push(str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(2), str('a'), str('bb'));
  for (const [k, v] of Object.entries(kv)) {
    parts.push(str(k));
    if (typeof v === 'string') parts.push(u32(8), str(v));
    else parts.push(u32(4), u32(v));
  }
  // tensor infos: name, one dimension, type, offset
  for (const name of tensors) parts.push(str(name), u32(1), u64(1), u32(0), u64(0));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, Buffer.concat(parts));
}
