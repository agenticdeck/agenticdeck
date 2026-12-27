/**
 * Turns a GitHub remote URL into "owner/repo" (lowercase, GitHub names are case-insensitive).
 * Accepts SSH (`git@github.com:u/r.git`, `ssh://git@github.com[:22]/u/r`), HTTPS with or without
 * credentials, `git://` and bare `github.com/u/r`. Returns null for anything that isn't GitHub.
 */
export function normalizeGitHubRemote(remote: string): string | null {
  let s = remote.trim();
  if (!s) return null;
  let rest: string | null = null;
  const scp = /^[\w.-]+@(?:www\.)?github\.com:(.+)$/i.exec(s);
  if (scp) {
    rest = scp[1]!;
  } else {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return null;
    }
    if (!['http:', 'https:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol)) return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'github.com') return null;
    rest = decodeURIComponent(url.pathname);
  }
  const parts = rest
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
  return `${owner}/${repo}`.toLowerCase();
}
