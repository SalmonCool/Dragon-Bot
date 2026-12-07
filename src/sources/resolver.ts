import { findSound } from '../audio/library.js';
import { touchByName, touchEntry } from '../audio/manifest.js';
import type { Category } from '../audio/paths.js';
import { session, type EntryResolver } from '../audio/session.js';
import { ResolveError, resolveSearch, resolveUrl } from './youtube.js';

/**
 * Turns a deferred queue entry into a playable file.
 *
 * Installed into the session at startup rather than imported by it: sources/youtube
 * already imports audio/eviction, which imports audio/session, so a direct
 * session -> sources dependency would close that cycle.
 */

/** The music queue only ever deals in long-form audio. */
const MUSIC_CATEGORY: Category = 'tracks';

const resolve: EntryResolver = async (entry, onProgress) => {
  switch (entry.source.kind) {
    case 'library': {
      const sound = await findSound(MUSIC_CATEGORY, entry.source.name);
      if (!sound) {
        // The library is a directory scan, so a file can disappear between being
        // queued and being played — notably via /storage clear or cache eviction.
        throw new ResolveError(`"${entry.source.name}" is no longer in the library.`);
      }
      await touchByName(sound.name);
      return { name: sound.name, path: sound.path, title: sound.title };
    }

    case 'url': {
      const track = await resolveUrl(entry.source.url, MUSIC_CATEGORY, onProgress);
      if (track.cached) await touchEntry(track.id);
      return {
        name: track.name,
        path: track.path,
        title: track.title,
        durationSeconds: track.durationSeconds,
      };
    }

    case 'spotify': {
      const track = await resolveSearch(
        entry.source.query,
        MUSIC_CATEGORY,
        entry.source.spotifyId,
        onProgress,
      );
      if (track.cached) await touchEntry(track.id);
      return {
        name: track.name,
        path: track.path,
        title: track.title,
        durationSeconds: track.durationSeconds,
      };
    }
  }
};

export function installResolver(): void {
  session.setResolver(resolve);
}
