import type { CredentialStore } from './credential-store.js';
import type { GitHubService } from './github-service.js';
import { pushTokenToGh, readGhToken } from './gh-setup.js';

/** Which login AgenticDeck uses: gh's own (asked for on demand), a stored token, or none on purpose. */
export type GitHubLoginKind = 'gh' | 'token' | 'signed-out';

/** What is needed to renew an expiring browser (device flow) sign-in. */
export interface GitHubRenewal {
  clientId: string;
  refreshToken: string;
  /** Epoch milliseconds when the access token stops working. */
  expiresAt: number;
}

export interface RenewedGitHubToken {
  accessToken: string;
  /** Each refresh token works once, so the new one must be stored. */
  refreshToken: string;
  /** Seconds. */
  expiresIn: number;
}

/** GitHub refused the refresh token: only a new sign-in helps (unlike a network failure). */
export class RefreshTokenRejectedError extends Error {}

/** Real-world access the credential store needs; tests leave it out so they never touch a real login. */
export interface GitHubLoginHooks {
  ghToken(): Promise<string | null>;
  renew(clientId: string, refreshToken: string): Promise<RenewedGitHubToken>;
  /** Called after the old token stopped working. */
  onRenewed?(oldToken: string, newToken: string): Promise<void>;
}

/** Renew this long before the token expires, so a git push never starts with a dying token. */
export const RENEW_MARGIN_MS = 10 * 60_000;
const GH_CACHE_MS = 30_000;

/** Uses this computer's `gh` login and keeps browser sign-ins renewed. */
export function connectGitHubLogin(store: CredentialStore, github: GitHubService): void {
  let cached: { token: string | null; at: number } | null = null;
  store.setGitHubLoginHooks({
    ghToken: async () => {
      if (cached && Date.now() - cached.at < GH_CACHE_MS) return cached.token;
      const token = await readGhToken();
      // A missing login isn't cached: the user may be signing in to gh right now
      cached = token ? { token, at: Date.now() } : null;
      return token;
    },
    renew: (clientId, refreshToken) => github.refreshAccessToken(clientId, refreshToken),
    onRenewed: async (oldToken, newToken) => {
      // gh may hold the token that just died (setup signs gh in with it); its own login is left alone
      if ((await readGhToken()) !== oldToken) return;
      await pushTokenToGh(newToken);
      cached = null;
    },
  });
}
