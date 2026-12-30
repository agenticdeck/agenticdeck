import { describe, expect, it } from 'vitest';
import { isSensitiveEnvVar, listStrippedEnvVars, sanitizeChildEnv } from '../src/index.js';

describe('env-hygiene', () => {
  const sampleEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/dev',
    USER: 'dev',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TZ: 'UTC',
    TMPDIR: '/tmp',
    GIT_AUTHOR_NAME: 'Dev User',
    GIT_AUTHOR_EMAIL: 'dev@example.com',
    GIT_COMMITTER_NAME: 'Dev User',
    GIT_COMMITTER_EMAIL: 'dev@example.com',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    NODE_ENV: 'test',
    CI: '1',
    CUSTOM_SAFE_FLAG: 'enabled',
    // Sensitive vars
    AWS_ACCESS_KEY_ID: 'AKIA123456',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AZURE_CLIENT_SECRET: 'azure-secret',
    GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/gcp.json',
    GH_TOKEN: 'ghp_xxx',
    GITHUB_TOKEN: 'ghp_yyy',
    NPM_TOKEN: 'npm_zzz',
    PYPI_TOKEN: 'pypi_123',
    OPENAI_API_KEY: 'sk-openai',
    ANTHROPIC_API_KEY: 'sk-ant',
    GEMINI_API_KEY: 'gm-key',
    LOCAL_CODE_AUTH_TOKEN: 'lc-secret',
    DATABASE_URL: 'postgres://user:pass@localhost/db',
    MY_SERVICE_API_KEY: 'svc-key',
    PAYMENTS_SECRET_KEY: 'pay-secret',
  };

  it('strips sensitive env vars while preserving PATH, locale, git identity, and runtime essentials', () => {
    const clean = sanitizeChildEnv(sampleEnv);

    // Preserved
    expect(clean.PATH).toBe(sampleEnv.PATH);
    expect(clean.HOME).toBe(sampleEnv.HOME);
    expect(clean.LANG).toBe(sampleEnv.LANG);
    expect(clean.LC_ALL).toBe(sampleEnv.LC_ALL);
    expect(clean.TZ).toBe(sampleEnv.TZ);
    expect(clean.TMPDIR).toBe(sampleEnv.TMPDIR);
    expect(clean.GIT_AUTHOR_NAME).toBe(sampleEnv.GIT_AUTHOR_NAME);
    expect(clean.GIT_AUTHOR_EMAIL).toBe(sampleEnv.GIT_AUTHOR_EMAIL);
    expect(clean.GIT_COMMITTER_NAME).toBe(sampleEnv.GIT_COMMITTER_NAME);
    expect(clean.GIT_COMMITTER_EMAIL).toBe(sampleEnv.GIT_COMMITTER_EMAIL);
    expect(clean.SSH_AUTH_SOCK).toBe(sampleEnv.SSH_AUTH_SOCK);
    expect(clean.NODE_ENV).toBe('test');
    expect(clean.CI).toBe('1');
    expect(clean.CUSTOM_SAFE_FLAG).toBe('enabled');

    // Stripped
    for (const key of [
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AZURE_CLIENT_SECRET',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'NPM_TOKEN',
      'PYPI_TOKEN',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'LOCAL_CODE_AUTH_TOKEN',
      'DATABASE_URL',
      'MY_SERVICE_API_KEY',
      'PAYMENTS_SECRET_KEY',
    ]) {
      expect(clean[key], `expected ${key} to be stripped`).toBeUndefined();
    }
  });

  it('supports explicit allowlist (exact names and wildcard prefixes)', () => {
    const clean = sanitizeChildEnv(sampleEnv, {
      allowlist: ['GH_TOKEN', 'AWS_*'],
    });
    expect(clean.GH_TOKEN).toBe('ghp_xxx');
    expect(clean.AWS_ACCESS_KEY_ID).toBe('AKIA123456');
    expect(clean.AWS_SECRET_ACCESS_KEY).toBe('aws-secret');
    // Still stripped
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.NPM_TOKEN).toBeUndefined();
  });

  it('applies CLI profiles to allow only that CLI own auth variables', () => {
    const claudeEnv = sanitizeChildEnv(sampleEnv, { profile: 'claude' });
    expect(claudeEnv.ANTHROPIC_API_KEY).toBe('sk-ant');
    expect(claudeEnv.OPENAI_API_KEY).toBeUndefined();
    expect(claudeEnv.GEMINI_API_KEY).toBeUndefined();
    expect(claudeEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    const codexEnv = sanitizeChildEnv(sampleEnv, { profile: 'codex' });
    expect(codexEnv.OPENAI_API_KEY).toBe('sk-openai');
    expect(codexEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(codexEnv.GEMINI_API_KEY).toBeUndefined();

    const agyEnv = sanitizeChildEnv(sampleEnv, { profile: 'antigravity' });
    expect(agyEnv.GEMINI_API_KEY).toBe('gm-key');
    expect(agyEnv.GOOGLE_APPLICATION_CREDENTIALS).toBe('/home/dev/gcp.json');
    expect(agyEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(agyEnv.OPENAI_API_KEY).toBeUndefined();
  });

  it('supports enabled: false opt-out and extraStrip', () => {
    const untouched = sanitizeChildEnv(sampleEnv, { enabled: false });
    expect(untouched.AWS_SECRET_ACCESS_KEY).toBe('aws-secret');
    expect(untouched).not.toBe(sampleEnv);

    const extra = sanitizeChildEnv(sampleEnv, { extraStrip: ['CUSTOM_SAFE_*'] });
    expect(extra.CUSTOM_SAFE_FLAG).toBeUndefined();
  });

  it('matches case-insensitively while preserving original key casing and reports stripped keys', () => {
    const mixed: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      Aws_Secret_Access_Key: 'secret',
      github_token: 'tok',
    };
    const clean = sanitizeChildEnv(mixed);
    expect(clean.Path).toBe('C:\\Windows\\System32');
    expect(clean.Aws_Secret_Access_Key).toBeUndefined();
    expect(clean.github_token).toBeUndefined();

    expect(listStrippedEnvVars(mixed)).toEqual(['Aws_Secret_Access_Key', 'github_token']);
    expect(isSensitiveEnvVar('aws_session_token')).toBe(true);
    expect(isSensitiveEnvVar('PATH')).toBe(false);
    expect(isSensitiveEnvVar('GIT_AUTHOR_EMAIL')).toBe(false);
  });
});
