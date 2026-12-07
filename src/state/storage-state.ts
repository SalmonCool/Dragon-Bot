import { session } from '../audio/session.js';
import { report, type StorageReport } from '../audio/storage.js';

/**
 * A cached storage reading, readable synchronously.
 *
 * buildSnapshot() is synchronous and runs on every state change, but report() does a
 * statfs plus a stat per file — far too heavy to repeat that often. So the snapshot
 * serves the last known reading and triggers a refresh in the background when it has
 * gone stale.
 *
 * No timer is needed: storage only changes when something is downloaded or evicted,
 * and those already produce state changes.
 */

const TTL_MS = 15_000;

let cached: StorageReport | undefined;
let readAt = 0;
let refreshing = false;

export interface StorageView {
  freeBytes: number;
  totalBytes: number;
  cacheUsedBytes: number;
  /** 0 when eviction is disabled. */
  cacheCapBytes: number;
}

function toView(value: StorageReport): StorageView {
  return {
    freeBytes: value.freeBytes,
    totalBytes: value.totalBytes,
    cacheUsedBytes: value.cache.usedBytes,
    cacheCapBytes: value.cache.capBytes,
  };
}

/** The last known reading, or null before the first one completes. */
export function currentStorage(): StorageView | null {
  if (Date.now() - readAt > TTL_MS) void refresh();
  return cached ? toView(cached) : null;
}

/**
 * Reads storage and, if the numbers moved, emits a change so open browsers update.
 *
 * Guarded against overlap: the read is slow enough that several snapshots can be
 * built while one is in flight.
 */
export async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;

  try {
    const next = await report();
    const changed =
      !cached ||
      cached.freeBytes !== next.freeBytes ||
      cached.cache.usedBytes !== next.cache.usedBytes;

    cached = next;
    readAt = Date.now();

    // Emitting unconditionally would loop: the snapshot build that triggered this
    // refresh would be repeated for a value that had not moved.
    if (changed) session.emit('change');
  } catch (error) {
    // A failed reading must not break the snapshot; the UI shows the stale value.
    console.error('Storage reading failed:', error);
    readAt = Date.now();
  } finally {
    refreshing = false;
  }
}
