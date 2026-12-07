import { findSound } from '../audio/library.js';
import type { NewEntry } from '../audio/queue.js';
import { isSpotifyUrl, resolveSpotifyTrack } from './spotify.js';
import { isUrl, ResolveError } from './youtube.js';

/**
 * Builds a queue entry from whatever the user typed, without downloading anything.
 *
 * Only the cheap lookups happen here. A Spotify link costs two small HTTP requests
 * and yields a real title and artist up front; a library name is already on disk, so
 * its entry starts ready. A YouTube URL is the one case where the title is unknown
 * until yt-dlp runs, so the URL stands in and is overwritten once resolved.
 *
 * Shared by the Discord commands and the web API so the two cannot drift.
 */
export async function buildMusicEntry(input: string, loop: boolean): Promise<NewEntry> {
  const trimmed = input.trim();

  if (isSpotifyUrl(trimmed)) {
    const track = await resolveSpotifyTrack(trimmed);
    return {
      title: track.title,
      artist: track.artist,
      loop,
      source: { kind: 'spotify', spotifyId: track.spotifyId, query: track.query },
    };
  }

  if (isUrl(trimmed)) {
    return {
      // Replaced with the real title the moment yt-dlp reports it.
      title: trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed,
      loop,
      source: { kind: 'url', url: trimmed },
    };
  }

  const sound = await findSound('tracks', trimmed);
  if (!sound) {
    throw new ResolveError(
      `No track named \`${trimmed}\` in the library, and that isn't a URL.`,
    );
  }

  // Already on disk: path is set, so this entry never needs resolving.
  return {
    title: sound.title,
    loop,
    name: sound.name,
    path: sound.path,
    source: { kind: 'library', name: sound.name },
  };
}
