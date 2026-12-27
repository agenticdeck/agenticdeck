import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyPlanToManifest,
  attachmentPlaceholder,
  CHAT_SYNC_CAPS,
  chatContentHash,
  ChatSyncCipher,
  ChatSyncCryptoError,
  compressedSize,
  conflictCopy,
  decodeChatDocument,
  emptyManifest,
  encodeChatDocument,
  exportChat,
  normalizeGitHubRemote,
  parseManifest,
  planChatSync,
  serializeManifest,
  truncateUtf8,
  type ChatSyncManifest,
  type ExportableSession,
  type StoredMessage,
} from '../src/index.js';

const FAST = { logN: 10 }; // cheap scrypt for tests

function session(over: Partial<ExportableSession & Record<string, unknown>> = {}): ExportableSession {
  return {
    id: 's1',
    title: 'My chat',
    backend: 'claude-code',
    modelId: null,
    approvalMode: 'ask',
    plan: [],
    compactedSummary: null,
    createdAt: 1,
    updatedAt: 100,
    claudeModel: 'opus',
    ...over,
  } as ExportableSession;
}

let n = 0;
function msg(over: Partial<StoredMessage>): StoredMessage {
  n += 1;
  return { id: `m${n}`, sessionId: 's1', turnId: 't1', role: 'user', content: 'hi', createdAt: n, ...over };
}

describe('chat export and caps', () => {
  it('keeps only workspace-independent fields', () => {
    const s = { ...session(), worktreePath: 'C:/x', claudeSessionId: 'abc', antigravityConversationId: 'g', workspaceId: 'w' };
    const doc = exportChat(s, [msg({ content: 'hello' })], { machine: 'pc' });
    const json = JSON.stringify(doc);
    expect(json).not.toContain('C:/x');
    expect(json).not.toContain('abc');
    expect(doc).not.toHaveProperty('workspaceId');
    expect(doc.models).toEqual({ modelId: null, claudeModel: 'opus', antigravityModel: null, codexModel: null });
    expect(doc.lastWriterMachine).toBe('pc');
    expect(doc.messages[0]).toMatchObject({ role: 'user', content: 'hello', turnId: 't1' });
  });

  it('drops thinking, diff, file paths and replaces images/binary attachments', () => {
    const doc = exportChat(
      session(),
      [
        msg({
          content: 'see',
          thinking: 'secret reasoning',
          diff: '+x',
          filePath: '/home/u/a.ts',
          images: [{ mimeType: 'image/png', data: 'AAAA' }],
          attachments: [
            { id: 'a', name: 'shot.png', mimeType: 'image/png', size: 4, kind: 'image', savedPath: '/p/shot.png', data: 'AAAA' },
            { id: 'b', name: 'blob.bin', mimeType: 'application/octet-stream', size: 4, kind: 'file' },
            { id: 'c', name: 'big.txt', mimeType: 'text/plain', size: 9000, kind: 'file', textContent: 'x'.repeat(9000) },
            { id: 'd', name: 'small.ts', mimeType: 'text/plain', size: 3, kind: 'file', textContent: 'abc' },
            { id: 'e', name: 'mentioned.ts', mimeType: 'text/plain', size: 3, kind: 'file', textContent: 'm', mention: true },
          ],
        }),
      ],
      { machine: 'pc' },
    );
    const m = doc.messages[0]!;
    const json = JSON.stringify(doc);
    expect(json).not.toContain('secret reasoning');
    expect(json).not.toContain('/home/u');
    expect(json).not.toContain('/p/shot.png');
    expect(json).not.toContain('AAAA');
    const byName = Object.fromEntries(m.attachments!.map((a) => [a.name, a]));
    expect(byName['shot.png']!.text).toBe(attachmentPlaceholder('shot.png'));
    expect(byName['shot.png']!.text).toBe('[attachment shot.png not synced]');
    expect(byName['blob.bin']!.text).toBe('[attachment blob.bin not synced]');
    expect(byName['image-1']!.text).toBe('[attachment image-1 not synced]');
    expect(Buffer.byteLength(byName['big.txt']!.text)).toBeLessThan(4 * 1024 + 50);
    expect(byName['big.txt']!.truncated).toBe(true);
    expect(byName['small.ts']).toEqual({ name: 'small.ts', mimeType: 'text/plain', text: 'abc' });
    expect(byName['mentioned.ts']).toBeUndefined();
  });

  it('caps tool output and tool call arguments at 1 KB', () => {
    const doc = exportChat(
      session(),
      [
        msg({ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'write_file', arguments: { content: 'y'.repeat(5000) } }] }),
        msg({ role: 'tool', content: 'z'.repeat(5000), toolCallId: 'c1', toolName: 'write_file' }),
      ],
      { machine: 'pc' },
    );
    const [a, t] = doc.messages;
    expect(Buffer.byteLength(JSON.stringify(a!.toolCalls![0]!.arguments))).toBeLessThan(1100);
    expect(a!.toolCalls![0]!.arguments).toHaveProperty('_truncated');
    expect(t!.content.startsWith('z'.repeat(1024))).toBe(true);
    expect(t!.content).toContain('tool output cut for sync');
    expect(Buffer.byteLength(t!.content)).toBeLessThan(1100);
    expect(t!.toolCallId).toBe('c1');
  });

  it('truncateUtf8 never splits a character', () => {
    const r = truncateUtf8('aé€😀', 4); // a(1) é(2) €(3)
    expect(r.cut).toBe(true);
    expect(r.text).toBe('aé');
  });

  it('drops oldest tool outputs first to fit the compressed cap, and notes it', () => {
    const rnd = () => crypto.randomBytes(600).toString('hex'); // incompressible-ish, > 1 KB after cap
    const messages: StoredMessage[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push(msg({ role: 'tool', content: rnd(), toolCallId: `c${i}` }));
      messages.push(msg({ role: 'user', content: `question ${i}` }));
    }
    const caps = { chatCompressedBytes: 20 * 1024 };
    const doc = exportChat(session(), messages, { machine: 'pc', caps });
    expect(compressedSize(doc)).toBeLessThanOrEqual(20 * 1024);
    expect(doc.truncated!.droppedToolOutputs).toBeGreaterThan(0);
    expect(doc.truncated!.trimmedMessages).toBe(0);
    expect(doc.truncated!.note).toContain('sync cap');
    const tools = doc.messages.filter((m) => m.role === 'tool');
    expect(tools[0]!.content).toContain('dropped');
    expect(tools[tools.length - 1]!.content).not.toContain('dropped');
    expect(doc.messages.filter((m) => m.role === 'user')).toHaveLength(40);
  });

  it('trims oldest message bodies when dropping tool outputs is not enough', () => {
    const messages = Array.from({ length: 30 }, (_, i) => msg({ content: crypto.randomBytes(1500).toString('hex') + i }));
    const doc = exportChat(session(), messages, { machine: 'pc', caps: { chatCompressedBytes: 30 * 1024 } });
    expect(compressedSize(doc)).toBeLessThanOrEqual(30 * 1024);
    expect(doc.truncated!.trimmedMessages).toBeGreaterThan(0);
    expect(doc.messages[0]!.content).toContain('message cut for sync');
    expect(doc.messages[29]!.content).not.toContain('cut for sync');
    expect(doc.messages).toHaveLength(30);
  });

  it('does not mark small chats as truncated, and uses the 512 KB default', () => {
    expect(CHAT_SYNC_CAPS.chatCompressedBytes).toBe(512 * 1024);
    const doc = exportChat(session(), [msg({})], { machine: 'pc' });
    expect(doc.truncated).toBeUndefined();
  });

  it('hash ignores the writer machine but sees content changes', () => {
    const m = [msg({ content: 'same' })];
    const a = exportChat(session(), m, { machine: 'pc' });
    const b = exportChat(session(), m, { machine: 'deck' });
    expect(chatContentHash(a)).toBe(chatContentHash(b));
    const c = exportChat(session({ title: 'Other' }), m, { machine: 'pc' });
    expect(chatContentHash(c)).not.toBe(chatContentHash(a));
  });

  it('conflictCopy gives a new id and a "(from <machine>)" suffix', () => {
    const doc = exportChat(session(), [], { machine: 'deck' });
    const copy = conflictCopy(doc, 'new-id');
    expect(copy.id).toBe('new-id');
    expect(copy.title).toBe('My chat (from deck)');
    expect(conflictCopy(copy, 'x').title).toBe('My chat (from deck)');
  });
});

describe('chat sync crypto', () => {
  it('round-trips a chat through gzip + AES-256-GCM', () => {
    const cipher = new ChatSyncCipher('correct horse', FAST);
    const doc = exportChat(session(), [msg({ content: 'olá 😀' })], { machine: 'pc' });
    const file = encodeChatDocument(doc, cipher);
    expect(file.subarray(0, 4).toString('ascii')).toBe('LCS1');
    expect(file.includes(Buffer.from('olá'))).toBe(false);
    // A fresh instance with the same passphrase reads it (salt comes from the header).
    const back = decodeChatDocument(file, new ChatSyncCipher('correct horse', FAST));
    expect(back).toEqual(doc);
  });

  it('uses a fresh nonce per file', () => {
    const cipher = new ChatSyncCipher('p', FAST);
    expect(cipher.encrypt('same').equals(cipher.encrypt('same'))).toBe(false);
  });

  it('wrong passphrase gives a clear error type, not garbage', () => {
    const file = new ChatSyncCipher('right', FAST).encrypt('{"a":1}');
    const wrong = new ChatSyncCipher('wrong', FAST);
    let err: unknown;
    try {
      wrong.decrypt(file);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatSyncCryptoError);
    expect((err as ChatSyncCryptoError).code).toBe('wrong-passphrase');
    expect((err as Error).message).toMatch(/passphrase is wrong/);
  });

  it('detects tampering, foreign files and future versions', () => {
    const cipher = new ChatSyncCipher('p', FAST);
    const file = cipher.encrypt('hello');
    const tampered = Buffer.from(file);
    tampered[tampered.length - 20]! ^= 1;
    expect(() => cipher.decrypt(tampered)).toThrow(expect.objectContaining({ code: 'wrong-passphrase' }));
    expect(() => cipher.decrypt(Buffer.from('not a sync file at all, sorry, nope'))).toThrow(
      expect.objectContaining({ code: 'not-a-sync-file' }),
    );
    const future = Buffer.from(file);
    future[4] = 99;
    expect(() => cipher.decrypt(future)).toThrow(expect.objectContaining({ code: 'unsupported-version' }));
  });

  it('key check verifies the passphrase', () => {
    const check = new ChatSyncCipher('p1', FAST).makeKeyCheck();
    expect(new ChatSyncCipher('p1', FAST).verifyKeyCheck(check)).toBe(true);
    expect(new ChatSyncCipher('p2', FAST).verifyKeyCheck(check)).toBe(false);
  });

  it('rejects an empty passphrase', () => {
    expect(() => new ChatSyncCipher('')).toThrow();
  });
});

describe('manifest', () => {
  it('round-trips and tolerates empty input', () => {
    expect(parseManifest(null)).toEqual(emptyManifest());
    expect(parseManifest('')).toEqual(emptyManifest());
    const m: ChatSyncManifest = {
      version: 1,
      chats: { b: { updatedAt: 2, hash: 'h2', lastWriterMachine: 'deck' }, a: { updatedAt: 1, hash: 'h1', lastWriterMachine: 'pc' } },
      deleted: { z: 5 },
      keyCheck: 'abc',
    };
    expect(parseManifest(serializeManifest(m))).toEqual(m);
    expect(serializeManifest(m).indexOf('"a"')).toBeLessThan(serializeManifest(m).indexOf('"b"'));
  });

  it('refuses a newer manifest version', () => {
    expect(() => parseManifest('{"version":99,"chats":{},"deleted":{}}')).toThrow(/newer/);
  });
});

describe('merge planner', () => {
  const entry = (hash: string, updatedAt = 10, machine = 'deck') => ({ hash, updatedAt, lastWriterMachine: machine });
  const manifest = (chats: ChatSyncManifest['chats'] = {}, deleted: ChatSyncManifest['deleted'] = {}): ChatSyncManifest => ({
    version: 1,
    chats,
    deleted,
  });
  const plan = (input: Partial<Parameters<typeof planChatSync>[0]>) =>
    planChatSync({ local: [], remote: manifest(), lastSynced: {}, newId: () => 'copy-1', now: 1000, ...input });

  it('upload: local only', () => {
    expect(plan({ local: [{ id: 'a', hash: 'h', updatedAt: 5 }] }).actions).toEqual([{ type: 'upload', id: 'a' }]);
  });

  it('import: remote only', () => {
    expect(plan({ remote: manifest({ a: entry('h') }) }).actions).toEqual([{ type: 'import', id: 'a' }]);
  });

  it('unchanged: same hash on both sides', () => {
    const p = plan({ local: [{ id: 'a', hash: 'h', updatedAt: 5 }], remote: manifest({ a: entry('h') }) });
    expect(p.actions).toEqual([]);
    expect(p.unchanged).toEqual(['a']);
  });

  it('update-remote: only local changed since last sync', () => {
    const p = plan({
      local: [{ id: 'a', hash: 'h2', updatedAt: 20 }],
      remote: manifest({ a: entry('h1') }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
    });
    expect(p.actions).toEqual([{ type: 'update-remote', id: 'a' }]);
  });

  it('update-local: only remote changed since last sync', () => {
    const p = plan({
      local: [{ id: 'a', hash: 'h1', updatedAt: 10 }],
      remote: manifest({ a: entry('h2', 20) }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
    });
    expect(p.actions).toEqual([{ type: 'update-local', id: 'a' }]);
  });

  it('keep-both: both changed since last sync', () => {
    const p = plan({
      local: [{ id: 'a', hash: 'hL', updatedAt: 20 }],
      remote: manifest({ a: entry('hR', 21, 'deck') }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
    });
    expect(p.actions).toEqual([{ type: 'keep-both', id: 'a', copyId: 'copy-1', remoteMachine: 'deck' }]);
  });

  it('keep-both: same id with different content and no sync history', () => {
    const p = plan({ local: [{ id: 'a', hash: 'hL', updatedAt: 20 }], remote: manifest({ a: entry('hR') }) });
    expect(p.actions[0]!.type).toBe('keep-both');
  });

  it('delete-local: deleted remotely, unchanged here', () => {
    const p = plan({
      local: [{ id: 'a', hash: 'h1', updatedAt: 10 }],
      remote: manifest({}, { a: 50 }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
    });
    expect(p.actions).toEqual([{ type: 'delete-local', id: 'a', deletedAt: 50 }]);
  });

  it('tombstone stops a stale machine re-uploading a deleted chat', () => {
    // Never synced from this machine, older than the deletion: must not come back.
    const p = plan({ local: [{ id: 'a', hash: 'h1', updatedAt: 10 }], remote: manifest({}, { a: 50 }) });
    expect(p.actions).toEqual([{ type: 'delete-local', id: 'a', deletedAt: 50 }]);
  });

  it('upload with resurrect: edited here after the remote deletion', () => {
    const p = plan({
      local: [{ id: 'a', hash: 'h2', updatedAt: 60 }],
      remote: manifest({}, { a: 50 }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
    });
    expect(p.actions).toEqual([{ type: 'upload', id: 'a', resurrect: true }]);
  });

  it('delete-remote: deleted here (inferred from last-synced state), remote unchanged', () => {
    const p = plan({ remote: manifest({ a: entry('h1') }), lastSynced: { a: { hash: 'h1', updatedAt: 10 } } });
    expect(p.actions).toEqual([{ type: 'delete-remote', id: 'a', deletedAt: 1000 }]);
  });

  it('delete-remote uses the recorded local deletion time', () => {
    const p = plan({
      remote: manifest({ a: entry('h1') }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
      localDeleted: { a: 77 },
    });
    expect(p.actions).toEqual([{ type: 'delete-remote', id: 'a', deletedAt: 77 }]);
  });

  it('import again: deleted here but edited elsewhere afterwards', () => {
    const p = plan({
      remote: manifest({ a: entry('h2', 90) }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
      localDeleted: { a: 80 },
    });
    expect(p.actions).toEqual([{ type: 'import', id: 'a' }]);
  });

  it('delete-remote: deleted here after the remote edit', () => {
    const p = plan({
      remote: manifest({ a: entry('h2', 70) }),
      lastSynced: { a: { hash: 'h1', updatedAt: 10 } },
      localDeleted: { a: 80 },
    });
    expect(p.actions).toEqual([{ type: 'delete-remote', id: 'a', deletedAt: 80 }]);
  });

  it('forget: gone on both sides', () => {
    const p = plan({ remote: manifest({}, { a: 50 }), lastSynced: { a: { hash: 'h1', updatedAt: 10 } } });
    expect(p.actions).toEqual([]);
    expect(p.forget).toEqual(['a']);
  });

  it('tombstone for a synced chat missing on both sides without one', () => {
    const p = plan({ lastSynced: { a: { hash: 'h1', updatedAt: 10 } } });
    expect(p.actions).toEqual([{ type: 'delete-remote', id: 'a', deletedAt: 1000 }]);
  });

  it('a remote entry newer than its tombstone counts as present', () => {
    const p = plan({ remote: manifest({ a: entry('h', 60) }, { a: 50 }) });
    expect(p.actions).toEqual([{ type: 'import', id: 'a' }]);
  });

  it('is pure and sorted', () => {
    const input = {
      local: [
        { id: 'b', hash: 'h', updatedAt: 1 },
        { id: 'a', hash: 'h', updatedAt: 1 },
      ],
      remote: manifest({ c: entry('h') }),
      lastSynced: {},
      now: 1,
    };
    const frozen = JSON.stringify(input);
    const p1 = planChatSync(input);
    expect(JSON.stringify(input)).toBe(frozen);
    expect(planChatSync(input)).toEqual(p1);
    expect(p1.actions.map((a) => a.id)).toEqual(['a', 'b', 'c']);
  });

  it('applyPlanToManifest writes entries, tombstones and clears resurrected ones', () => {
    const remote = manifest({ a: entry('h1'), d: entry('hd') }, { r: 50 });
    const p = {
      actions: [
        { type: 'upload' as const, id: 'n' },
        { type: 'update-remote' as const, id: 'a' },
        { type: 'keep-both' as const, id: 'k', copyId: 'k2', remoteMachine: 'deck' },
        { type: 'delete-remote' as const, id: 'd', deletedAt: 99 },
        { type: 'upload' as const, id: 'r', resurrect: true },
        { type: 'import' as const, id: 'x' },
      ],
      unchanged: [],
      forget: [],
    };
    const e = (h: string) => ({ hash: h, updatedAt: 100, lastWriterMachine: 'pc' });
    const next = applyPlanToManifest(remote, p, { n: e('n'), a: e('a2'), k: e('k'), k2: e('k2'), r: e('r') });
    expect(Object.keys(next.chats).sort()).toEqual(['a', 'k', 'k2', 'n', 'r']);
    expect(next.chats.a!.hash).toBe('a2');
    expect(next.deleted).toEqual({ d: 99 });
    expect(remote.chats.d).toBeDefined(); // input untouched
    expect(() => applyPlanToManifest(remote, p, {})).toThrow(/Missing manifest entry/);
  });
});

describe('GitHub remote normalization', () => {
  it.each([
    ['git@github.com:User/Repo.git', 'user/repo'],
    ['https://github.com/user/repo', 'user/repo'],
    ['https://github.com/user/repo.git', 'user/repo'],
    ['https://github.com/user/repo/', 'user/repo'],
    ['https://x-access-token:abc@github.com/user/repo.git', 'user/repo'],
    ['http://www.github.com/user/repo', 'user/repo'],
    ['ssh://git@github.com/user/repo.git', 'user/repo'],
    ['ssh://git@github.com:22/user/repo', 'user/repo'],
    ['git://github.com/user/repo.git', 'user/repo'],
    ['github.com/user/my.repo', 'user/my.repo'],
    ['  git@github.com:user/repo.git\n', 'user/repo'],
  ])('%s → %s', (remote, key) => {
    expect(normalizeGitHubRemote(remote)).toBe(key);
  });

  it('treats the SSH and HTTPS forms of one repo as the same key', () => {
    expect(normalizeGitHubRemote('git@github.com:u/r.git')).toBe(normalizeGitHubRemote('https://github.com/u/r'));
  });

  it.each(['', 'https://gitlab.com/u/r', 'git@gitlab.com:u/r.git', 'https://github.com/u', 'https://github.com/u/r/tree/main', 'C:/repos/r', 'not a url'])(
    'rejects %s',
    (remote) => {
      expect(normalizeGitHubRemote(remote)).toBeNull();
    },
  );
});
