import { config, requireGuildId } from '../config.js';

/**
 * Looks up guild members by name, so an admin can add people without anyone
 * hunting for an 18-digit Discord id.
 *
 * Uses the REST member-search endpoint with the bot token. Worth noting it needs no
 * privileged intent: intents gate gateway events, not REST calls, so this works with
 * the same minimal intent set the bot already runs.
 */

const REQUEST_TIMEOUT_MS = 8_000;

/** Discord's own ceiling for this endpoint, and more than a picker needs. */
const MAX_RESULTS = 10;

export interface DirectoryMatch {
  id: string;
  username: string;
  /** Display name or server nickname, whichever exists — nicer in a picker. */
  displayName: string;
}

export class DirectoryError extends Error {}

interface MemberPayload {
  user?: { id?: unknown; username?: unknown; global_name?: unknown };
  nick?: unknown;
}

export async function searchGuildMembers(query: string): Promise<DirectoryMatch[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];

  const guildId = requireGuildId();
  const url =
    `https://discord.com/api/v10/guilds/${guildId}/members/search` +
    `?query=${encodeURIComponent(trimmed)}&limit=${MAX_RESULTS}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bot ${config.token}` },
      signal: controller.signal,
    });

    if (response.status === 429) {
      throw new DirectoryError('Discord is rate-limiting the search. Try again shortly.');
    }
    if (!response.ok) {
      throw new DirectoryError(
        `Discord rejected the member search (${response.status}).`,
      );
    }

    const members = (await response.json()) as MemberPayload[];
    if (!Array.isArray(members)) return [];

    return members
      .map((member): DirectoryMatch | undefined => {
        const user = member.user;
        if (typeof user?.id !== 'string' || typeof user.username !== 'string') {
          return undefined;
        }
        const nick = typeof member.nick === 'string' ? member.nick : undefined;
        const global = typeof user.global_name === 'string' ? user.global_name : undefined;
        return {
          id: user.id,
          username: user.username,
          displayName: nick ?? global ?? user.username,
        };
      })
      .filter((match): match is DirectoryMatch => match !== undefined);
  } catch (error) {
    if (error instanceof DirectoryError) throw error;
    throw new DirectoryError('Could not reach Discord to search members.');
  } finally {
    clearTimeout(timer);
  }
}
