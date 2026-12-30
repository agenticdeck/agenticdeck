import type { EnvHygieneOptions, EnvHygieneProfile } from '../types/index.js';

/**
 * Exact environment variable names and prefix/suffix patterns treated as sensitive
 * and stripped from child processes unless explicitly allowlisted.
 */
const SENSITIVE_EXACT = new Set<string>([
  // Cloud credentials
  'GOOGLE_APPLICATION_CREDENTIALS',
  'DO_API_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'CF_API_TOKEN',
  'FLY_API_TOKEN',
  'VERCEL_TOKEN',
  'NETLIFY_AUTH_TOKEN',
  'HEROKU_API_KEY',
  'RAILWAY_TOKEN',
  'FIREBASE_TOKEN',
  // Git / registry / CI tokens
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITHUB_PAT',
  'GH_ENTERPRISE_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
  'BITBUCKET_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'YARN_NPM_AUTH_TOKEN',
  'PNPM_AUTH_TOKEN',
  'PYPI_TOKEN',
  'TWINE_PASSWORD',
  'CARGO_REGISTRY_TOKEN',
  'NUGET_API_KEY',
  'RUBYGEMS_API_KEY',
  'DOCKER_PASSWORD',
  'DOCKER_TOKEN',
  // LLM / AI provider keys
  'OPENAI_API_KEY',
  'OPENAI_ADMIN_KEY',
  'OPENAI_ORG_ID',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'COHERE_API_KEY',
  'TOGETHER_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'HUGGING_FACE_HUB_TOKEN',
  'HF_TOKEN',
  'REPLICATE_API_TOKEN',
  // SaaS / DB / Vault secrets
  'SENTRY_AUTH_TOKEN',
  'DATADOG_API_KEY',
  'STRIPE_API_KEY',
  'STRIPE_SECRET_KEY',
  'SLACK_TOKEN',
  'SLACK_BOT_TOKEN',
  'DISCORD_TOKEN',
  'TELEGRAM_BOT_TOKEN',
  'DATABASE_URL',
  'POSTGRES_PASSWORD',
  'PGPASSWORD',
  'MYSQL_PWD',
  'REDIS_PASSWORD',
  'VAULT_TOKEN',
  // AgenticDeck internal auth secrets
  'LOCAL_CODE_AUTH_TOKEN',
  'LOCAL_CODE_TOKEN',
  'LOCAL_CODE_PAIRING_SECRET',
  'AGENTICDECK_TOKEN',
]);

const SENSITIVE_PREFIXES = [
  'AWS_',
  'AZURE_',
  'GOOGLE_CLOUD_',
  'GCP_',
  'GCLOUD_',
  'CLOUDSDK_',
  'DIGITALOCEAN_',
  'POETRY_PYPI_TOKEN_',
  'LOCAL_CODE_PAIRING_',
];

const SENSITIVE_SUFFIXES = [
  '_API_KEY',
  '_SECRET_KEY',
  '_ACCESS_KEY',
  '_PRIVATE_KEY',
  '_AUTH_TOKEN',
  '_ACCESS_TOKEN',
  '_SECRET_TOKEN',
  '_CLIENT_SECRET',
];

/**
 * Runtime essentials that are never stripped by generic suffix rules
 * (can still be stripped if explicitly listed in `extraStrip`).
 */
const ESSENTIAL_EXACT = new Set<string>([
  'PATH',
  'PATHEXT',
  'HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SHELL',
  'COMSPEC',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'PAGER',
  'EDITOR',
  'VISUAL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMP',
  'TEMP',
  'TMPDIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'SYSTEMROOT',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NODE_OPTIONS',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'PNPM_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'VIRTUAL_ENV',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SSH_AUTH_SOCK',
  // Git identity & operation
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_TERMINAL_PROMPT',
  'GIT_PAGER',
  'GIT_DIR',
  'GIT_WORK_TREE',
]);

const ESSENTIAL_PREFIXES = ['LC_', 'XDG_', 'GIT_CONFIG_', 'NVM_', 'COREPACK_', 'CONDA_'];

/** Env vars automatically allowlisted for each agent CLI profile. */
const PROFILE_ALLOWLISTS: Record<EnvHygieneProfile, readonly string[]> = {
  shell: [],
  generic: [],
  claude: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_*',
    'ENABLE_TOOL_SEARCH',
  ],
  codex: [
    'OPENAI_API_KEY',
    'OPENAI_ORG_ID',
    'OPENAI_BASE_URL',
    'CODEX_*',
  ],
  antigravity: [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GENAI_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'AGY_*',
  ],
};

function matchesEnvPattern(keyUpper: string, pattern: string): boolean {
  const p = pattern.trim().toUpperCase();
  if (!p) return false;
  if (p === '*') return true;
  if (p.endsWith('*') && !p.slice(0, -1).includes('*')) {
    return keyUpper.startsWith(p.slice(0, -1));
  }
  if (!p.includes('*')) return keyUpper === p;
  const escaped = p
    .split('*')
    .map((part) => part.replace(/[.+^${}()|[\]\\?]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(keyUpper);
}

function isEssentialEnvVar(keyUpper: string): boolean {
  if (ESSENTIAL_EXACT.has(keyUpper)) return true;
  return ESSENTIAL_PREFIXES.some((prefix) => keyUpper.startsWith(prefix));
}

/** Returns true if an environment variable name is considered sensitive by built-in rules. */
export function isSensitiveEnvVar(name: string): boolean {
  const upper = name.trim().toUpperCase();
  if (!upper) return false;
  if (isEssentialEnvVar(upper)) return false;
  if (SENSITIVE_EXACT.has(upper)) return true;
  if (SENSITIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (SENSITIVE_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return true;
  return false;
}

/**
 * Strips unrelated sensitive environment variables from a child process env while preserving
 * `PATH`, locale, git identity, runtime essentials, and any explicitly allowlisted variables
 * (including profile-specific auth vars for a given CLI).
 */
export function sanitizeChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: EnvHygieneOptions = {}
): NodeJS.ProcessEnv {
  if (options.enabled === false) {
    return { ...baseEnv };
  }

  const profilePatterns = options.profile ? PROFILE_ALLOWLISTS[options.profile] : [];
  const allowPatterns = [...profilePatterns, ...(options.allowlist ?? [])];
  const extraStripPatterns = options.extraStrip ?? [];

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();

    if (extraStripPatterns.some((pattern) => matchesEnvPattern(upper, pattern))) {
      continue;
    }

    const isAllowed = allowPatterns.some((pattern) => matchesEnvPattern(upper, pattern));
    if (!isAllowed && isSensitiveEnvVar(upper)) {
      continue;
    }

    result[key] = value;
  }

  return result;
}

/** Returns the list of environment variable names that `sanitizeChildEnv` would strip. */
export function listStrippedEnvVars(
  baseEnv: NodeJS.ProcessEnv,
  options: EnvHygieneOptions = {}
): string[] {
  if (options.enabled === false) return [];
  const sanitized = sanitizeChildEnv(baseEnv, options);
  return Object.keys(baseEnv).filter((key) => baseEnv[key] !== undefined && !(key in sanitized));
}
