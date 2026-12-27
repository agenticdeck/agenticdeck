/** Fails a scene when the page shows who or where the recording was made. */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { REPO_DIR } from './env.mjs';

const GENERIC = new Set(['', 'localhost', 'user', 'root', 'demo']);

/** The real identity, read before the environment is isolated. */
export function realIdentity(repoDir = REPO_DIR) {
  const git = (...args) => {
    try {
      return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  const both = (key) => [git('config', key), git('config', '--global', key)];
  return {
    username: os.userInfo().username,
    home: os.homedir(),
    hostname: os.hostname(),
    gitNames: both('user.name'),
    gitEmails: both('user.email'),
  };
}

/**
 * Terms to look for. Names match as whole words, so the user "deck" doesn't trip on "AgenticDeck";
 * the username is also case-sensitive, since it can be an ordinary word ("Steam Deck").
 */
export function privacyTerms(identity) {
  const terms = [
    { kind: 'username', value: identity.username, wholeWord: true, caseSensitive: true },
    { kind: 'home path', value: identity.home },
    { kind: 'hostname', value: identity.hostname, wholeWord: true },
    { kind: 'hostname', value: identity.hostname?.split('.')[0], wholeWord: true },
    ...(identity.gitNames ?? []).map((value) => ({ kind: 'git name', value, wholeWord: true })),
    ...(identity.gitEmails ?? []).map((value) => ({ kind: 'git email', value })),
  ];
  const seen = new Set();
  return terms.filter((t) => {
    const key = `${t.kind}:${t.value}`;
    if (!t.value || GENERIC.has(t.value.toLowerCase()) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The terms found in `text`: kind plus a short masked context, so logs don't repeat the value. */
export function findPrivateText(text, terms) {
  const hits = [];
  for (const term of terms) {
    const body = escapeRe(term.value);
    const source = term.wholeWord ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body;
    const match = new RegExp(source, term.caseSensitive ? 'u' : 'iu').exec(text);
    if (!match) continue;
    const before = text.slice(Math.max(0, match.index - 25), match.index);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 25);
    hits.push({ kind: term.kind, context: `${before}[${term.kind}]${after}`.replace(/\s+/g, ' ').trim() });
  }
  return hits;
}

/** Runs in the page: the text on screen (field values included), and tooltips plus the tab title. */
export function collectPageText() {
  const visible = [document.body?.innerText ?? ''];
  const hidden = [document.title];
  for (const el of document.querySelectorAll('input, textarea, select, [title]')) {
    hidden.push(el.title);
    if (el.tagName === 'SELECT') visible.push(...[...el.options].map((o) => o.text));
    else if (el.type !== 'password') visible.push(el.value, el.placeholder);
  }
  const join = (parts) => parts.filter((p) => typeof p === 'string' && p).join('\n');
  return { visible: join(visible), hidden: join(hidden) };
}

export class PrivacyError extends Error {
  constructor(where, hits) {
    super(`Privacy check failed (${where}): ${hits.map((h) => `${h.kind} in "${h.context}"`).join('; ')}`);
    this.name = 'PrivacyError';
    this.hits = hits;
  }
}

/** Checks every frame of the page. Terms with `visibleOnly` may appear in tooltips. */
export async function checkPage(page, terms, where) {
  const texts = await Promise.all(page.frames().map((f) => f.evaluate(collectPageText).catch(() => ({ visible: '', hidden: '' }))));
  const hits = [
    ...findPrivateText(texts.map((t) => t.visible).join('\n'), terms),
    ...findPrivateText(texts.map((t) => t.hidden).join('\n'), terms.filter((t) => !t.visibleOnly)),
  ];
  if (hits.length > 0) throw new PrivacyError(where, hits);
}
