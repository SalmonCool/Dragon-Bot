import { randomUUID } from 'node:crypto';

/**
 * The music queue.
 *
 * Entries carry a stable id and are queued *before* they have a file. That matters
 * for two reasons:
 *
 * - Importing a playlist must be instant. Fifty tracks is fifty YouTube searches and
 *   fifty downloads; resolving them up front would take twenty minutes, fill the disk
 *   with tracks nobody plays, and blow Discord's interaction window. Entries are
 *   resolved just-in-time as the queue advances instead.
 * - Removing or reordering one entry needs a handle. Titles and library names both
 *   repeat — queue the same track twice and there is nothing to tell the two apart.
 */

export type EntryState = 'pending' | 'resolving' | 'ready' | 'failed';

/** How an entry becomes a playable file, deferred until it is needed. */
export type EntrySource =
  | { kind: 'library'; name: string }
  | { kind: 'url'; url: string }
  | { kind: 'spotify'; spotifyId: string; query: string };

export interface QueueEntry {
  /** Stable for the entry's lifetime. The handle for remove/move/play-now. */
  id: string;
  /** Known from the moment it is queued, even before resolution. */
  title: string;
  artist?: string;
  loop: boolean;
  state: EntryState;
  /** Why resolution failed, shown in the UI rather than only logged. */
  error?: string;
  source: EntrySource;

  // Filled in once resolved.
  name?: string;
  path?: string;
  durationSeconds?: number;
  /** 0..1 while downloading, when yt-dlp reports progress. */
  progress?: number;
}

export interface NewEntry {
  title: string;
  artist?: string;
  loop?: boolean;
  source: EntrySource;
  /** Set when the file is already known, so no resolution is needed. */
  name?: string;
  path?: string;
  durationSeconds?: number;
}

export function makeEntry(input: NewEntry): QueueEntry {
  const resolved = input.path !== undefined;
  return {
    id: randomUUID(),
    title: input.title,
    artist: input.artist,
    loop: input.loop ?? false,
    state: resolved ? 'ready' : 'pending',
    source: input.source,
    name: input.name,
    path: input.path,
    durationSeconds: input.durationSeconds,
  };
}

export class MusicQueue {
  private entries: QueueEntry[] = [];

  /** When set, a finished track goes back to the end instead of being discarded. */
  repeat = false;

  get size(): number {
    return this.entries.length;
  }

  list(): readonly QueueEntry[] {
    return [...this.entries];
  }

  find(id: string): QueueEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  /** Appends and returns the 1-based position. */
  add(entry: QueueEntry): number {
    this.entries.push(entry);
    return this.entries.length;
  }

  addMany(entries: readonly QueueEntry[]): number {
    this.entries.push(...entries);
    return this.entries.length;
  }

  /** Removes the first entry and returns it. */
  take(): QueueEntry | undefined {
    return this.entries.shift();
  }

  peek(): QueueEntry | undefined {
    return this.entries[0];
  }

  remove(id: string): QueueEntry | undefined {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index === -1) return undefined;
    return this.entries.splice(index, 1)[0];
  }

  /**
   * Moves an entry so it plays next, returning it without removing it from play.
   * The caller starts it; this only reorders.
   */
  promote(id: string): QueueEntry | undefined {
    const entry = this.remove(id);
    if (entry) this.entries.unshift(entry);
    return entry;
  }

  /** Moves an entry to a 0-based index, clamped into range. */
  move(id: string, toIndex: number): boolean {
    const from = this.entries.findIndex((entry) => entry.id === id);
    if (from === -1) return false;

    const [entry] = this.entries.splice(from, 1);
    if (!entry) return false;

    const target = Math.max(0, Math.min(toIndex, this.entries.length));
    this.entries.splice(target, 0, entry);
    return true;
  }

  /** Fisher-Yates, so every ordering is equally likely. */
  shuffle(): number {
    for (let i = this.entries.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const a = this.entries[i]!;
      const b = this.entries[j]!;
      this.entries[i] = b;
      this.entries[j] = a;
    }
    return this.entries.length;
  }

  clear(): number {
    const removed = this.entries.length;
    this.entries = [];
    return removed;
  }

  /** The next entries that have no file yet — candidates for pre-fetching. */
  unresolved(limit: number): QueueEntry[] {
    return this.entries.filter((entry) => entry.state === 'pending').slice(0, limit);
  }
}
