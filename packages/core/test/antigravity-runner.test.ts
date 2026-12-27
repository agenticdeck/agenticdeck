import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_READ_ONLY_NOTE,
  buildAntigravityInvocation,
  runAntigravityTurn,
  toolCallFilePaths,
  type AgentEvent,
  type StoredMessage,
} from '../src/index.js';

const temps: string[] = [];

afterEach(async () => {
  await Promise.all(temps.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeFakeAgy(lines: unknown[], stderr = '', exitCode = 0): Promise<{ dir: string; script: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-agy-runner-'));
  temps.push(dir);
  const script = path.join(dir, 'fake-agy.mjs');
  const body =
    lines.map((l) => `process.stdout.write(${JSON.stringify(JSON.stringify(l) + '\n')});`).join('\n') +
    (stderr ? `\nprocess.stderr.write(${JSON.stringify(stderr)});` : '') +
    `\nprocess.exit(${exitCode});\n`;
  await fs.writeFile(script, body, 'utf8');
  return { dir, script };
}

describe('Antigravity CLI runner', () => {
  it('maps approval modes cleanly in buildAntigravityInvocation', () => {
    const ask = buildAntigravityInvocation({ prompt: 'Why is startup slow?', approvalMode: 'ask' });
    expect(ask.args[1]).toContain('Why is startup slow?');
    expect(ask.args[1]).toContain(ANTIGRAVITY_READ_ONLY_NOTE);
    expect(ask.args).not.toContain('--dangerously-skip-permissions');
    expect(ask.args).not.toContain('--mode');

    const autoEdit = buildAntigravityInvocation({ prompt: 'Fix it', approvalMode: 'auto-edit' });
    expect(autoEdit.args[1]).toBe('Fix it');
    expect(autoEdit.args).toContain('--mode');
    expect(autoEdit.args).toContain('accept-edits');
    expect(autoEdit.args).not.toContain('--dangerously-skip-permissions');

    const autoAll = buildAntigravityInvocation({ prompt: 'Ship it', approvalMode: 'auto-all' });
    expect(autoAll.args[1]).toBe('Ship it');
    expect(autoAll.args).toContain('--dangerously-skip-permissions');
    expect(autoAll.args).not.toContain('--mode');

    const review = buildAntigravityInvocation({ prompt: 'Review', approvalMode: 'ask', readOnly: true });
    expect(review.args[1]).toBe('Review');
    expect(review.args).toContain('--mode');
    expect(review.args).toContain('plan');
    expect(review.args).toContain('--sandbox');

    const withAttachmentsDir = buildAntigravityInvocation({
      prompt: 'Follow-up turn',
      approvalMode: 'ask',
      attachmentsDir: path.join(os.tmpdir(), 'att-sess-1'),
    });
    const addDirIdx = withAttachmentsDir.args.indexOf('--add-dir');
    expect(addDirIdx).toBeGreaterThan(-1);
    expect(withAttachmentsDir.args[addDirIdx + 1]).toBe(path.join(os.tmpdir(), 'att-sess-1'));

    const attDir = path.join(os.tmpdir(), 'att-sess-2');
    const withAttachment = buildAntigravityInvocation({
      prompt: 'Inspect screenshot',
      approvalMode: 'ask',
      attachmentsDir: attDir,
      attachments: [
        {
          id: 'a1',
          name: 'bug.png',
          mimeType: 'image/png',
          size: 42,
          kind: 'image',
          savedPath: path.join(attDir, 'bug.png'),
        },
      ],
    });
    expect(withAttachment.args.filter((a) => a === '--add-dir')).toHaveLength(1);
    expect(withAttachment.args[withAttachment.args.indexOf('--add-dir') + 1]).toBe(attDir);
  });

  it('persists ERROR tool steps, extracts capital Path, and emits turn_error on headless denied_actions', async () => {
    const { dir, script } = await writeFakeAgy(
      [
        { event: 'init', conversation_id: 'conv-denied' },
        { event: 'step_update', step_update: { conversation_id: 'conv-denied', step_index: 0, state: 'DONE', step_type: 'user_input' } },
        {
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-denied',
            step_index: 1,
            state: 'DONE',
            step_type: 'agent_response',
            usage: { output_tokens: 298, thinking_tokens: 207 },
          },
        },
        {
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-denied',
            step_index: 2,
            state: 'ACTIVE',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', parameters: { CommandLine: 'git fetch origin' } },
          },
        },
        {
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-denied',
            step_index: 2,
            state: 'ERROR',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: {
              name: 'run_command',
              parameters: { CommandLine: 'git fetch origin' },
              error: { type: 'TOOL_ERROR', message: 'permission check failed: user denied permission to run command' },
            },
          },
        },
        {
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-denied',
            step_index: 3,
            state: 'ACTIVE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: { name: 'read_file', parameters: { Path: 'C:\\projects\\app\\package.json' } },
          },
        },
        {
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-denied',
            step_index: 3,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: { name: 'read_file', parameters: { Path: 'C:\\projects\\app\\package.json' } },
          },
        },
        {
          event: 'result',
          result: {
            conversation_id: 'conv-denied',
            status: 'SUCCESS',
            response: '',
            denied_actions: [{ action: 'command', display_name: 'Bash' }],
          },
        },
      ],
      'agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for.\n',
      0
    );

    const events: AgentEvent[] = [];
    const persisted: StoredMessage[] = [];

    await expect(
      runAntigravityTurn({
        prompt: 'test',
        workspacePath: dir,
        sessionId: 's1',
        turnId: 't1',
        approvalMode: 'ask',
        binaryOverride: process.execPath,
        argsOverride: [script],
        skipAuthCheck: true,
        onEvent: (e) => events.push(e),
        onMessagePersist: (m) => persisted.push(m),
      })
    ).rejects.toThrow(/Bash \(command\).*Auto-All/i);

    // Failed run_command must be persisted and emitted as an error tool_result instead of vanishing
    const cmdMsg = persisted.find((m) => m.toolName === 'run_command');
    expect(cmdMsg).toBeDefined();
    expect(cmdMsg?.isError).toBe(true);
    expect(cmdMsg?.content).toContain('user denied permission');

    // read_file with capital `Path` populates filePath
    const readMsg = persisted.find((m) => m.toolName === 'read_file');
    expect(readMsg?.filePath).toBe('C:\\projects\\app\\package.json');
    expect(readMsg?.isError).toBe(false);

    // Emits turn_error (not a silent turn_complete)
    const errEvt = events.find((e) => e.type === 'turn_error');
    expect(errEvt).toBeDefined();
    expect(events.some((e) => e.type === 'turn_complete')).toBe(false);
  });

  it('emits turn_error when agy exits 0 without producing any assistant response', async () => {
    const { dir, script } = await writeFakeAgy(
      [
        { event: 'init', conversation_id: 'conv-empty' },
        { event: 'result', result: { conversation_id: 'conv-empty', status: 'SUCCESS', response: '' } },
      ],
      'warning: --mode auto is not available\nagy: no output produced\n',
      0
    );

    const events: AgentEvent[] = [];
    await expect(
      runAntigravityTurn({
        prompt: 'test',
        workspacePath: dir,
        sessionId: 's2',
        turnId: 't2',
        approvalMode: 'ask',
        binaryOverride: process.execPath,
        argsOverride: [script],
        skipAuthCheck: true,
        onEvent: (e) => events.push(e),
        onMessagePersist: () => {},
      })
    ).rejects.toThrow(/agy: no output produced/);

    expect(events.some((e) => e.type === 'turn_error')).toBe(true);
    expect(events.some((e) => e.type === 'turn_complete')).toBe(false);
  });

  it('tracks capital Path arguments on Antigravity write_file/edit_file tools', () => {
    expect(toolCallFilePaths({ name: 'write_file', arguments: { Path: 'src/a.ts' } })).toEqual(['src/a.ts']);
    expect(toolCallFilePaths({ name: 'edit_file', arguments: { Path: 'src/b.ts' } })).toEqual(['src/b.ts']);
  });
});
