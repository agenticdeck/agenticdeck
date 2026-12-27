import { describe, expect, it } from 'vitest';
import { redactSecrets, sanitizeTurnFailure, stderrTail } from '../src/index.js';

describe('redacting failure details', () => {
  it('hides keys, tokens, passwords and logins in URLs', () => {
    const secrets = [
      'sk-ant-api03-AbCdEf123456789',
      'ghp_abcdefghijklmnopqrst1234',
      'AIzaSyA1234567890abcdefghijk',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl',
    ];
    for (const secret of secrets) expect(redactSecrets(`failed with ${secret} today`, {})).toBe('failed with [redacted] today');
    expect(redactSecrets('Authorization: Bearer abc.def-123456', {})).not.toContain('abc.def');
    expect(redactSecrets('{"refresh_token": "abcdefgh12345"}', {})).toBe('{"refresh_token": "[redacted]"}');
    expect(redactSecrets('clone https://me:hunter2@host/x.git', {})).toBe('clone https://[redacted]@host/x.git');
    expect(redactSecrets('value s3cr3t-value leaked', { MY_API_KEY: 's3cr3t-value' })).toBe('value [redacted] leaked');
  });

  it('leaves ordinary errors readable', () => {
    const text = 'Error: ENOENT src/token.ts:12 (exit code 1), used 1200 tokens at https://example.test/a@b';
    expect(redactSecrets(text, {})).toBe(text);
  });

  it('keeps the end of stderr without colours, and never half a secret', () => {
    expect(stderrTail('\u001b[31mred\u001b[0m\n')).toBe('red');
    expect(stderrTail('  \n')).toBeUndefined();
    const tail = stderrTail(`sk-${'a'.repeat(3000)}${'b'.repeat(3000)}\nlast line`);
    expect(tail).toBe('[redacted]\nlast line');
  });

  it('always leaves a message', () => {
    expect(sanitizeTurnFailure(' ')).toEqual({ error: 'The turn failed without giving a reason.' });
  });
});
