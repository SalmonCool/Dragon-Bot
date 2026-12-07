import type { Category } from '../audio/paths.js';
import { ResolveError, resolveSearch, type ResolvedTrack } from './youtube.js';

/**
 * Spotify link resolution.
 *
 * Spotify audio cannot be downloaded — it is DRM-protected and only playable through
 * their own client with a Premium session. What a link *can* give us is metadata, so
 * a Spotify URL is resolved to "artist title" and that is searched on YouTube. The
 * track you hear is therefore a YouTube match, not the Spotify master, and may be a
 * different mix, a live take, or a cover.
 *
 * No API credentials are needed: the public oEmbed endpoint supplies the title and
 * the page's Open Graph tags supply the artist.
 */

const OEMBED = 'https://open.spotify.com/oembed?url=';
const EMBED = 'https://open.spotify.com/embed/track/';
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Crawler user agent, deliberately.
 *
 * Spotify serves browsers a JavaScript shell with no metadata in the HTML, and
 * crawlers a pre-rendered page. A browser-shaped UA returns 156KB containing
 * nothing useful.
 */
const USER_AGENT = 'facebookexternalhit/1.1';

export interface SpotifyTrack {
  /** Spotify's track id, used as a cache alias so repeat links skip the search. */
  spotifyId: string;
  title: string;
  artist?: string;
  /** What to search YouTube for. */
  query: string;
}

export function isSpotifyUrl(input: string): boolean {
  return /^(?:https?:\/\/(?:open|play)\.spotify\.com\/|spotify:)/i.test(input.trim());
}

/**
 * Pulls the track id out of a Spotify link.
 *
 * Handles the `intl-xx` locale prefix and the `spotify:track:` URI form, and rejects
 * the link types we deliberately don't support.
 */
function extractTrackId(input: string): string {
  const value = input.trim();

  const unsupported = value.match(
    /(?:spotify[:.]com\/(?:intl-\w+\/)?|spotify:)(playlist|album|artist|episode|show)/i,
  );
  if (unsupported) {
    const kind = unsupported[1]!.toLowerCase();
    throw new ResolveError(
      `Spotify ${kind} links aren't supported — only individual tracks. ` +
        `Open the ${kind}, right-click a song, and copy its link instead.`,
    );
  }

  const match =
    value.match(/open\.spotify\.com\/(?:intl-\w+\/)?track\/([A-Za-z0-9]+)/i) ??
    value.match(/spotify:track:([A-Za-z0-9]+)/i);

  if (!match) {
    throw new ResolveError("That doesn't look like a Spotify track link.");
  }

  return match[1]!;
}

async function get(url: string, accept: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: accept },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new ResolveError(`Spotify returned ${response.status} for that link.`);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof ResolveError) throw error;
    throw new ResolveError('Could not reach Spotify to look up that track.');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Artists come from the embed page's inline JSON, which carries a proper
 * `"artists": [{ "name": ... }]` array.
 *
 * Preferred over the og:description tag because it is structured rather than a
 * "Artist · Album · Song · Year" string that has to be split on a separator, and
 * because the embed page is ~11KB against ~178KB for the full page.
 *
 * Still scraping, so treated as optional — if the shape changes we search on the
 * title alone, which works but matches less precisely.
 */
function parseArtists(html: string): string[] | undefined {
  const block = html.match(/"artists":\s*(\[[^\]]*\])/);
  if (!block) return undefined;

  const names = [...block[1]!.matchAll(/"name":\s*"([^"]+)"/g)].map((match) => match[1]!);
  if (names.length === 0) return undefined;

  // Two artists is plenty for a search query; more just adds noise.
  return names.slice(0, 2);
}

/** How the track is named back to the user in errors. */
function describe(track: SpotifyTrack): string {
  return track.artist ? `"${track.title}" by ${track.artist}` : `"${track.title}"`;
}

/**
 * Rewrites a YouTube-side failure into something that makes sense to someone who
 * pasted a Spotify link.
 *
 * Without this, a search landing on a live stream reports "That is a live stream" to
 * a user who pasted a three-minute song — technically accurate and completely
 * baffling. Naming the track and the step that failed is the difference between a
 * usable error and a confusing one.
 */
function explainSearchFailure(error: unknown, track: SpotifyTrack): ResolveError {
  const label = describe(track);

  if (!(error instanceof ResolveError)) {
    return new ResolveError(`Something went wrong looking for ${label} on YouTube.`);
  }

  if (/No results found/i.test(error.message)) {
    return new ResolveError(
      `Found ${label} on Spotify, but no match on YouTube. Spotify audio can't be ` +
        `downloaded, so tracks are matched by search — obscure or very new songs ` +
        `sometimes have none. Try pasting a YouTube link instead.`,
    );
  }

  // Duration caps, live streams, bot detection: keep the real reason, add the track.
  return new ResolveError(`Matched ${label} on YouTube, but couldn't use it — ${error.message}`);
}

export interface SpotifyResolution extends ResolvedTrack {
  /** What was searched on YouTube, so callers can show the match that was made. */
  query: string;
}

/**
 * Full Spotify link -> playable file. Both the Discord and web paths use this, so
 * their behaviour and error messages cannot drift apart.
 */
export async function resolveSpotifyLink(
  input: string,
  category: Category,
): Promise<SpotifyResolution> {
  const track = await resolveSpotifyTrack(input);

  try {
    const found = await resolveSearch(track.query, category, track.spotifyId);
    return { ...found, query: track.query };
  } catch (error) {
    throw explainSearchFailure(error, track);
  }
}

export async function resolveSpotifyTrack(input: string): Promise<SpotifyTrack> {
  const spotifyId = extractTrackId(input);
  const canonical = `https://open.spotify.com/track/${spotifyId}`;

  const oembedRaw = await get(`${OEMBED}${encodeURIComponent(canonical)}`, 'application/json');

  let title: string;
  try {
    title = (JSON.parse(oembedRaw) as { title?: string }).title?.trim() ?? '';
  } catch {
    throw new ResolveError('Could not read that track from Spotify.');
  }

  if (!title) {
    throw new ResolveError('Spotify returned no title for that track.');
  }

  // Best-effort: a failure here costs match accuracy, not the whole lookup.
  const artists = await get(`${EMBED}${spotifyId}`, 'text/html')
    .then(parseArtists)
    .catch(() => undefined);

  return {
    spotifyId,
    title,
    // Comma-separated for reading back to the user; space-separated for the search,
    // where punctuation only muddies the match.
    artist: artists?.join(', '),
    query: artists ? `${artists.join(' ')} ${title}` : title,
  };
}

// --- playlists and albums -------------------------------------------------

/** Hard cap on an import, so one link cannot make the queue unusable. */
export const MAX_PLAYLIST_TRACKS = 50;

export interface SpotifyPlaylistTrack {
  spotifyId: string;
  title: string;
  artist?: string;
  durationSeconds?: number;
  query: string;
}

export function isSpotifyCollectionUrl(input: string): boolean {
  return /open\.spotify\.com\/(?:intl-\w+\/)?(playlist|album)\/|spotify:(playlist|album):/i.test(
    input.trim(),
  );
}

function collectionRef(input: string): { kind: 'playlist' | 'album'; id: string } {
  const value = input.trim();
  const match =
    value.match(/open\.spotify\.com\/(?:intl-\w+\/)?(playlist|album)\/([A-Za-z0-9]+)/i) ??
    value.match(/spotify:(playlist|album):([A-Za-z0-9]+)/i);

  if (!match) throw new ResolveError("That doesn't look like a Spotify playlist or album link.");
  return { kind: match[1]!.toLowerCase() as 'playlist' | 'album', id: match[2]! };
}

/**
 * Pulls a JSON array out of embedded page data by brace counting.
 *
 * A regex cannot do this: trackList entries contain their own arrays (content
 * rating labels), so any non-greedy bracket match stops at the first inner `]`.
 * Strings are tracked too, since titles legitimately contain brackets.
 */
function extractJsonArray(html: string, key: string): unknown[] | undefined {
  const marker = `"${key}":`;
  const keyAt = html.indexOf(marker);
  if (keyAt === -1) return undefined;

  const start = html.indexOf('[', keyAt);
  if (start === -1) return undefined;

  // Compared as char codes rather than literals: a backslash in a string literal
  // is its own escaping hazard, and this scanner exists precisely to handle them.
  const QUOTE = 34;
  const BACKSLASH = 92;
  const OPEN_BRACKET = 91;
  const CLOSE_BRACKET = 93;
  const OPEN_BRACE = 123;
  const CLOSE_BRACE = 125;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < html.length; i += 1) {
    const code = html.charCodeAt(i);

    if (inString) {
      if (escaped) escaped = false;
      else if (code === BACKSLASH) escaped = true;
      else if (code === QUOTE) inString = false;
      continue;
    }

    if (code === QUOTE) {
      inString = true;
    } else if (code === OPEN_BRACKET || code === OPEN_BRACE) {
      depth += 1;
    } else if (code === CLOSE_BRACKET || code === CLOSE_BRACE) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1)) as unknown[];
        } catch {
          return undefined;
        }
      }
    }
  }

  return undefined;
}

interface EmbedTrack {
  uri?: string;
  title?: string;
  subtitle?: string;
  duration?: number;
}

/**
 * Reads a playlist or album's tracks from the embed page.
 *
 * Same credential-free route as a single track: the embed carries a structured
 * trackList with title, artist and duration per entry.
 */
export async function resolveSpotifyCollection(input: string): Promise<{
  kind: 'playlist' | 'album';
  tracks: SpotifyPlaylistTrack[];
  truncated: boolean;
}> {
  const { kind, id } = collectionRef(input);
  const html = await get(`https://open.spotify.com/embed/${kind}/${id}`, 'text/html');

  const raw = extractJsonArray(html, 'trackList');
  if (!raw || raw.length === 0) {
    throw new ResolveError(
      `Could not read any tracks from that Spotify ${kind}. It may be private or empty.`,
    );
  }

  const all = (raw as EmbedTrack[])
    .map((item): SpotifyPlaylistTrack | undefined => {
      const trackId = item.uri?.match(/spotify:track:([A-Za-z0-9]+)/)?.[1];
      const title = item.title?.trim();
      if (!trackId || !title) return undefined;

      const artist = item.subtitle?.trim() || undefined;
      // The subtitle lists every credited artist, which for a modern single can be
      // five names. Searching on all of them produces a 150-character query that
      // matches worse than the primary artist alone, so display and search diverge.
      const primary = artist?.split(/,\s*/).slice(0, 2).join(' ');

      return {
        spotifyId: trackId,
        title,
        artist,
        durationSeconds: item.duration ? Math.round(item.duration / 1000) : undefined,
        query: primary ? `${primary} ${title}` : title,
      };
    })
    .filter((track): track is SpotifyPlaylistTrack => track !== undefined);

  if (all.length === 0) {
    throw new ResolveError(`That Spotify ${kind} contained no playable tracks.`);
  }

  return {
    kind,
    tracks: all.slice(0, MAX_PLAYLIST_TRACKS),
    truncated: all.length > MAX_PLAYLIST_TRACKS,
  };
}
