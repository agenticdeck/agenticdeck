import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanNativeModels, type AppSettings } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { writeFakeGguf } from '../../core/test/fake-gguf.js';

const NEXTN_TENSOR = 'blk.32.nextn.eh_proj.weight';
const MTP_KV = { 'general.architecture': 'qwen3', 'qwen3.block_count': 33, 'qwen3.nextn_predict_layers': 1, 'qwen3.context_length': 8192 };
const PLAIN_KV = { 'general.architecture': 'llama', 'llama.block_count': 32, 'llama.context_length': 8192 };

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;
let home: string;
let models: string;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-spec-home-'));
  process.env.LOCAL_CODE_HOME = home;
  models = path.join(home, 'gguf');
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  delete process.env.FAKE_LOG;
  delete process.env.FAKE_FAIL;
  delete process.env.FAKE_HANG;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

describe('built-in MTP heads in a GGUF', () => {
  it('needs both the header key and the head tensors, in the model itself', async () => {
    await writeFakeGguf(path.join(models, 'with-heads.gguf'), MTP_KV, ['token_embd.weight', NEXTN_TENSOR]);
    await writeFakeGguf(path.join(models, 'key-only.gguf'), MTP_KV, ['token_embd.weight']);
    await writeFakeGguf(path.join(models, 'plain.gguf'), PLAIN_KV, ['token_embd.weight']);
    // Separate draft files: every layer is an MTP layer, or the `mtp-` name the converter gives them
    await writeFakeGguf(path.join(models, 'assistant.gguf'), { ...MTP_KV, 'qwen3.nextn_predict_layers': 33 }, [NEXTN_TENSOR]);
    await writeFakeGguf(path.join(models, 'mtp-with-heads.gguf'), MTP_KV, [NEXTN_TENSOR]);
    // A split model keeps the heads in its last part
    await writeFakeGguf(path.join(models, 'split-00001-of-00002.gguf'), MTP_KV, ['token_embd.weight']);
    await writeFakeGguf(path.join(models, 'split-00002-of-00002.gguf'), {}, ['blk.31.ffn.weight', NEXTN_TENSOR]);

    const found = await scanNativeModels([models]);
    expect(Object.fromEntries(found.map((m) => [m.id, m.mtpHeads]))).toEqual({
      'with-heads': true,
      'key-only': false,
      plain: false,
      assistant: false,
      'mtp-with-heads': false,
      split: true,
    });
  });
});

/** A `llama-server` stand-in: answers `--help`, health and one streamed reply with timings. */
function fakeServerScript(flags: string[]): string {
  return `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write(${JSON.stringify(flags.map((f) => `${f}   text`).join('\n') + '\n')});
  process.exit(0);
}
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const spec = after('--spec-type') || 'none';
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, after('--alias') + ' ' + spec + '\\n');
if (process.env.FAKE_FAIL === spec) {
  console.error('error: invalid speculative setup');
  process.exit(1);
}
const predicted_ms = { none: 2000, 'ngram-mod': 1000, 'draft-mtp': 1250 }[spec];
http
  .createServer((req, res) => {
    if (req.url === '/health') return res.end('ok');
    if (req.url === '/props') return res.end(JSON.stringify({ n_ctx: 5120 }));
    if (process.env.FAKE_HANG) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const timings = { predicted_n: 100, predicted_ms, ...(spec === 'none' ? {} : { draft_n: 40, draft_n_accepted: 30 }) };
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], timings }) + '\\n\\ndata: [DONE]\\n\\n');
  })
  .listen(Number(after('--port')), '127.0.0.1');
`;
}

interface Job {
  id: string;
  status: string;
  message: string;
  results?: Array<{ mode: string; tokensPerSecond?: number; draftTokens?: number; error?: string }>;
}

// The fake engine is a script with a shebang line
describe.skipIf(process.platform === 'win32')('speculative decoding in the built-in engine', () => {
  async function start(flags = ['--spec-type']) {
    await writeFakeGguf(path.join(models, 'spec-mtp-model.gguf'), MTP_KV, [NEXTN_TENSOR]);
    await writeFakeGguf(path.join(models, 'spec-plain-model.gguf'), PLAIN_KV);
    const serverPath = path.join(home, 'llama-server');
    await fs.writeFile(serverPath, fakeServerScript(flags), { mode: 0o755 });
    process.env.FAKE_LOG = path.join(home, 'loads.log');
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const native = daemon.sessions.native;
    native.readAvailableRam = async () => undefined; // not this computer's
    native.activeEngine = async () => ({ variant: 'cpu', tag: 'b1', serverPath, installedAt: Date.now() });
    await settings({ localProvider: 'native', nativeModelDirs: [models] });
    return native;
  }

  async function settings(patch: Partial<AppSettings>) {
    await fetch(`${daemon!.url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  /** One line per server start: `<model> <spec type>`. */
  async function loads(): Promise<string[]> {
    const log = await fs.readFile(process.env.FAKE_LOG!, 'utf8').catch(() => '');
    return log.split('\n').filter(Boolean);
  }

  async function finished(id: string): Promise<Job> {
    for (let i = 0; i < 400; i++) {
      const job = daemon!.sessions.native.getJob(id) as Job;
      if (job.status !== 'running') return job;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('The job did not finish.');
  }

  async function compare(modelId: string): Promise<Response> {
    return fetch(`${daemon!.url}/api/native/compare-speed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId }),
    });
  }

  it('is off by default and passes the chosen type only where it can work', async () => {
    const native = await start();
    await native.load('spec-mtp-model');
    await settings({ nativeModelSpeculation: { 'spec-mtp-model': 'mtp', 'spec-plain-model': 'mtp' } });
    await native.load('spec-mtp-model');
    await native.load('spec-plain-model'); // no heads
    await settings({ nativeModelSpeculation: { 'spec-plain-model': 'ngram' } });
    await native.load('spec-plain-model');
    await settings({ nativeExtraArgs: '--spec-default' });
    await native.load('spec-plain-model');
    await settings({ nativeExtraArgs: '' });
    await native.load('spec-plain-model', { extraArgs: ['--spec-default'] }); // a manual load's own arguments
    expect(await loads()).toEqual([
      'spec-mtp-model none',
      'spec-mtp-model draft-mtp',
      'spec-plain-model none',
      'spec-plain-model ngram-mod',
      'spec-plain-model none',
      'spec-plain-model none',
    ]);
  });

  it('skips the setting on an engine without --spec-type', async () => {
    const native = await start(['--other']);
    await settings({ nativeModelSpeculation: { 'spec-plain-model': 'ngram' } });
    await native.load('spec-plain-model');
    expect(await loads()).toEqual(['spec-plain-model none']);
    const res = await compare('spec-plain-model');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/does not support/);
  });

  it('reloads on the next turn only when the setting changed', async () => {
    const native = await start();
    const reasons: string[] = [];
    const turn = (id: string | null) => native.ensureLoaded(id, (info) => reasons.push(info.reason));
    await turn('spec-plain-model');
    await turn('spec-plain-model');
    await settings({ nativeModelSpeculation: { 'spec-plain-model': 'ngram' } });
    await turn('spec-plain-model');
    await turn('spec-plain-model');
    await settings({ nativeModelSpeculation: {} });
    await turn(null); // no model picked: the loaded one, reloaded without it
    expect(await loads()).toEqual(['spec-plain-model none', 'spec-plain-model ngram-mod', 'spec-plain-model none']);
    expect(reasons).toEqual(['not_loaded', 'switching', 'switching']);
  });

  it('loads without it when the engine rejects it, and does not retry every turn', async () => {
    const native = await start();
    process.env.FAKE_FAIL = 'draft-mtp';
    await settings({ nativeModelSpeculation: { 'spec-mtp-model': 'mtp' } });
    const state = await native.ensureLoaded('spec-mtp-model');
    expect(state.note).toMatch(/speculative decoding failed .*loaded without it/);
    await native.ensureLoaded('spec-mtp-model');
    expect(await loads()).toEqual(['spec-mtp-model draft-mtp', 'spec-mtp-model none']);
  });

  it('compares each option and restores the model that was loaded', async () => {
    const native = await start();
    await settings({ nativeModelSpeculation: { 'spec-plain-model': 'ngram' } });
    await native.load('spec-plain-model', { contextLength: 4096 });
    const res = await compare('spec-mtp-model');
    expect(res.status).toBe(202);
    const job = await finished(((await res.json()) as { job: Job }).job.id);
    expect(job.status).toBe('done');
    expect(job.results!.map((r) => [r.mode, r.tokensPerSecond, r.draftTokens])).toEqual([
      ['off', 50, undefined],
      ['ngram', 100, 40],
      ['mtp', 80, 40],
    ]);
    const state = native.server.getState();
    expect(state).toMatchObject({ status: 'loaded', modelId: 'spec-plain-model' });
    expect(state.options).toMatchObject({ contextLength: 4096, speculation: 'ngram' });
    // The restored model still counts as matching the saved setting
    const count = (await loads()).length;
    await native.ensureLoaded('spec-plain-model');
    expect(await loads()).toHaveLength(count);
  });

  it('leaves the engine empty if nothing was loaded, and reports an option that will not load', async () => {
    const native = await start();
    process.env.FAKE_FAIL = 'ngram-mod';
    const job = await finished((await native.compareSpeed('spec-plain-model')).id);
    expect(job.status).toBe('done');
    expect(job.results![0].tokensPerSecond).toBe(50);
    expect(job.results![1]).toMatchObject({ mode: 'ngram', error: expect.stringMatching(/could not be loaded/) });
    expect(native.server.getState().status).toBe('idle');
  });

  it('does not start during a chat turn or over --spec-* arguments', async () => {
    const native = await start();
    await expect(native.compareSpeed('spec-plain-model', () => true)).rejects.toThrow(/chat turn/);
    await settings({ nativeExtraArgs: '--spec-type ngram-simple' });
    await expect(native.compareSpeed('spec-plain-model')).rejects.toThrow(/extra llama-server arguments/);
    expect(await loads()).toEqual([]);
  });

  it('is stopped by a chat turn, which then gets its model', async () => {
    const native = await start();
    await native.load('spec-plain-model');
    process.env.FAKE_HANG = '1';
    const { id } = await native.compareSpeed('spec-mtp-model');
    while (!(await loads()).includes('spec-mtp-model none')) await new Promise((r) => setTimeout(r, 25));
    const state = await native.ensureLoaded('spec-plain-model');
    const job = await finished(id);
    expect(job).toMatchObject({ status: 'cancelled', message: 'Stopped because a chat turn needed the model.' });
    expect(state).toMatchObject({ status: 'loaded', modelId: 'spec-plain-model' });
    expect(native.server.getState()).toMatchObject({ status: 'loaded', modelId: 'spec-plain-model' });
  });
});
