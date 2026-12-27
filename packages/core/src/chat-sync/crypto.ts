import crypto from 'node:crypto';
import zlib from 'node:zlib';

/**
 * Encrypted file layout (all chat files and the manifest key check):
 *
 *   magic "LCS1" (4) | format version (1) | scrypt log2(N) (1) | r (1) | p (1)
 *   | salt (16) | nonce (12) | AES-256-GCM ciphertext of gzip(plaintext) | auth tag (16)
 *
 * The 36-byte header is authenticated as GCM additional data, so changing it fails decryption.
 */
export const CHAT_SYNC_MAGIC = 'LCS1';
export const CHAT_SYNC_CRYPTO_VERSION = 1;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = 4 + 1 + 3 + SALT_LEN + NONCE_LEN;
const DEFAULT_LOG_N = 15;
const DEFAULT_R = 8;
const DEFAULT_P = 1;

export type ChatSyncCryptoErrorCode = 'wrong-passphrase' | 'not-a-sync-file' | 'unsupported-version' | 'corrupt';

/** Thrown by `decrypt`. `code === 'wrong-passphrase'` also covers a file changed by someone else. */
export class ChatSyncCryptoError extends Error {
  readonly code: ChatSyncCryptoErrorCode;
  constructor(code: ChatSyncCryptoErrorCode, message: string) {
    super(message);
    this.name = 'ChatSyncCryptoError';
    this.code = code;
  }
}

export interface ChatSyncCipherOptions {
  /** scrypt cost as log2(N). Default 15 (N = 32768). Tests may lower it. */
  logN?: number;
}

function scryptKey(passphrase: string, salt: Buffer, logN: number, r: number, p: number): Buffer {
  const N = 2 ** logN;
  return crypto.scryptSync(passphrase.normalize('NFC'), salt, 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
}

/**
 * Encrypts and decrypts sync files with a key derived from the user's passphrase.
 * One salt is used for everything this instance writes (so scrypt runs once); keys for other
 * salts found while reading are derived on demand and cached. Every file gets a fresh nonce.
 */
export class ChatSyncCipher {
  private readonly passphrase: string;
  private readonly logN: number;
  private readonly writeSalt: Buffer;
  private readonly keys = new Map<string, Buffer>();

  constructor(passphrase: string, options: ChatSyncCipherOptions = {}) {
    if (!passphrase) throw new Error('A sync passphrase is required.');
    this.passphrase = passphrase;
    this.logN = options.logN ?? DEFAULT_LOG_N;
    if (!Number.isInteger(this.logN) || this.logN < 1 || this.logN > 17) throw new Error('Invalid scrypt cost.');
    this.writeSalt = crypto.randomBytes(SALT_LEN);
  }

  private key(salt: Buffer, logN: number, r: number, p: number): Buffer {
    const id = `${salt.toString('hex')}:${logN}:${r}:${p}`;
    let k = this.keys.get(id);
    if (!k) {
      k = scryptKey(this.passphrase, salt, logN, r, p);
      this.keys.set(id, k);
    }
    return k;
  }

  /** gzip, then AES-256-GCM. */
  encrypt(plaintext: Uint8Array | string): Buffer {
    const compressed = zlib.gzipSync(typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext);
    const header = Buffer.alloc(HEADER_LEN);
    header.write(CHAT_SYNC_MAGIC, 0, 'ascii');
    header[4] = CHAT_SYNC_CRYPTO_VERSION;
    header[5] = this.logN;
    header[6] = DEFAULT_R;
    header[7] = DEFAULT_P;
    this.writeSalt.copy(header, 8);
    const nonce = crypto.randomBytes(NONCE_LEN);
    nonce.copy(header, 8 + SALT_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key(this.writeSalt, this.logN, DEFAULT_R, DEFAULT_P), nonce);
    cipher.setAAD(header);
    const body = Buffer.concat([cipher.update(compressed), cipher.final()]);
    return Buffer.concat([header, body, cipher.getAuthTag()]);
  }

  /** Reverses `encrypt`. Throws `ChatSyncCryptoError` (never returns garbage). */
  decrypt(file: Uint8Array): Buffer {
    const buf = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
    if (buf.length < HEADER_LEN + TAG_LEN || buf.toString('ascii', 0, 4) !== CHAT_SYNC_MAGIC) {
      throw new ChatSyncCryptoError('not-a-sync-file', 'This is not a AgenticDeck chat sync file.');
    }
    if (buf[4] !== CHAT_SYNC_CRYPTO_VERSION) {
      throw new ChatSyncCryptoError(
        'unsupported-version',
        `Chat sync file format ${buf[4]} is not supported by this AgenticDeck version; update AgenticDeck.`,
      );
    }
    const logN = buf[5]!;
    const r = buf[6]!;
    const p = buf[7]!;
    // Anyone who can push to the branch can write this header: keep the work it asks for small (128 MB)
    if (logN < 1 || logN > 17 || r < 1 || r > 8 || p < 1 || p > 4) {
      throw new ChatSyncCryptoError('corrupt', 'Chat sync file header is damaged.');
    }
    const header = buf.subarray(0, HEADER_LEN);
    const salt = Buffer.from(buf.subarray(8, 8 + SALT_LEN));
    const nonce = buf.subarray(8 + SALT_LEN, HEADER_LEN);
    const body = buf.subarray(HEADER_LEN, buf.length - TAG_LEN);
    const tag = buf.subarray(buf.length - TAG_LEN);
    let compressed: Buffer;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key(salt, logN, r, p), nonce);
      decipher.setAAD(header);
      decipher.setAuthTag(tag);
      compressed = Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      throw new ChatSyncCryptoError(
        'wrong-passphrase',
        'Could not decrypt synced chats: the sync passphrase is wrong (or the file was changed).',
      );
    }
    try {
      return zlib.gunzipSync(compressed);
    } catch {
      throw new ChatSyncCryptoError('corrupt', 'Chat sync file is damaged (decompression failed).');
    }
  }

  /** Value stored in `manifest.keyCheck` so a passphrase can be verified before reading chats. */
  makeKeyCheck(): string {
    return this.encrypt(KEY_CHECK_TEXT).toString('base64');
  }

  /** True if `keyCheck` was made with this passphrase; throws `ChatSyncCryptoError` for damaged values. */
  verifyKeyCheck(keyCheck: string): boolean {
    try {
      return this.decrypt(Buffer.from(keyCheck, 'base64')).toString('utf8') === KEY_CHECK_TEXT;
    } catch (err) {
      if (err instanceof ChatSyncCryptoError && err.code === 'wrong-passphrase') return false;
      throw err;
    }
  }
}

const KEY_CHECK_TEXT = 'localcode-chat-sync-key-check';
