import { randomBytes } from 'node:crypto';

/**
 * Discord sign-in, authorization-code flow.
 *
 * Only the `identify` scope is requested: access is an explicit allowlist, so guild
 * membership and roles are never consulted and there is no reason to ask for them.
 * The less this app can see of someone's Discord account, the less a compromise of
 * it is worth.
 */

const AUTHORIZE = 'https://discord.com/oauth2/authorize';
const TOKEN = 'https://discord.com/api/v10/oauth2/token';
const ME = 'https://discord.com/api/v10/users/@me';

const REQUEST_TIMEOUT_MS = 10_000;

/** A sign-in should be completed promptly; stale state is a replay risk. */
const STATE_TTL_MS = 5 * 60 * 1000;

export interface OAuthSettings {
  clientId: string;
  clientSecret: string;
  /** Must match a redirect registered in the Developer Portal, exactly. */
  redirectUri: string;
}

export interface DiscordProfile {
  id: string;
  username: string;
  /** The display name, when set — nicer in the admin list than the handle. */
  globalName: string | null;
}

export class OAuthError extends Error {}

/**
 * Pending `state` values, which tie a callback to the browser that started it.
 *
 * Without this, anyone could feed the callback a code of their own choosing and have
 * the victim's browser adopt a session they control. Held in memory on purpose: a
 * restart mid-sign-in should invalidate the attempt rather than resume it.
 */
const pendingStates = new Map<string, number>();

function sweepStates(): void {
  const now = Date.now();
  for (const [value, expiresAt] of pendingStates) {
    if (expiresAt <= now) pendingStates.delete(value);
  }
}

export function beginState(): string {
  sweepStates();
  const state = randomBytes(24).toString('base64url');
  pendingStates.set(state, Date.now() + STATE_TTL_MS);
  return state;
}

/** Single-use: consuming a state prevents the same callback being replayed. */
export function consumeState(state: string | undefined): boolean {
  if (!state) return false;
  sweepStates();
  return pendingStates.delete(state);
}

export function authorizeUrl(settings: OAuthSettings, state: string): string {
  const params = new URLSearchParams({
    client_id: settings.clientId,
    response_type: 'code',
    redirect_uri: settings.redirectUri,
    scope: 'identify',
    state,
    // Always show the consent screen rather than silently reusing an approval, so
    // switching accounts is possible on a shared machine.
    prompt: 'consent',
  });
  return `${AUTHORIZE}?${params.toString()}`;
}

async function post(url: string, body: URLSearchParams): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      // The overwhelmingly common cause is a redirect_uri that does not match the
      // one registered, so say it rather than echoing Discord's terse error.
      throw new OAuthError(
        `Discord rejected the sign-in (${response.status}). Check that the redirect ` +
          `URI registered in the Developer Portal matches exactly. ${detail.slice(0, 160)}`,
      );
    }

    return await response.json();
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    throw new OAuthError('Could not reach Discord to complete sign-in.');
  } finally {
    clearTimeout(timer);
  }
}

export async function exchangeCode(
  settings: OAuthSettings,
  code: string,
): Promise<string> {
  const payload = await post(
    TOKEN,
    new URLSearchParams({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: settings.redirectUri,
    }),
  );

  const token = (payload as { access_token?: unknown }).access_token;
  if (typeof token !== 'string' || token.length === 0) {
    throw new OAuthError('Discord returned no access token.');
  }
  return token;
}

export async function fetchProfile(accessToken: string): Promise<DiscordProfile> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(ME, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });

    if (!response.ok) throw new OAuthError('Could not read your Discord profile.');

    const user = (await response.json()) as {
      id?: unknown;
      username?: unknown;
      global_name?: unknown;
    };

    if (typeof user.id !== 'string' || typeof user.username !== 'string') {
      throw new OAuthError('Discord returned an unexpected profile.');
    }

    return {
      id: user.id,
      username: user.username,
      globalName: typeof user.global_name === 'string' ? user.global_name : null,
    };
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    throw new OAuthError('Could not reach Discord to read your profile.');
  } finally {
    clearTimeout(timer);
  }
}
