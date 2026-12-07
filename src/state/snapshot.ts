import { session, type SessionProblem } from '../audio/session.js';
import type { EntryState, QueueEntry } from '../audio/queue.js';
import { currentStorage, type StorageView } from './storage-state.js';

/**
 * The serialisable view of what the bot is doing.
 *
 * Deliberately a plain data structure with no references to mixers, layers or voice
 * connections — it crosses a network boundary, and keeping it dumb means the web
 * layer can never accidentally reach into audio internals.
 */

export interface QueueItemView {
  /** Stable handle for remove / play-now / reorder. */
  id: string;
  title: string;
  artist: string | null;
  loop: boolean;
  /** pending and resolving entries have no file yet. */
  state: EntryState;
  /** 0..1 while downloading, else null. */
  progress: number | null;
  durationSeconds: number | null;
  /** Why it failed, so the UI can show it rather than silently skipping. */
  error: string | null;
}

export interface Snapshot {
  /** Whether the bot is in a voice channel. Controls are useless if false. */
  connected: boolean;
  channel: string | null;
  music: {
    current: QueueItemView | null;
    queue: QueueItemView[];
    paused: boolean;
    repeat: boolean;
  };
  ambience: { title: string } | null;
  sfx: { id: string; title: string }[];
  volumes: { music: number; ambience: number; sfx: number };
  /** null until the first reading completes. */
  storage: StorageView | null;
  /** Recent failures, newest first. Shown in the UI rather than only logged. */
  problems: SessionProblem[];
}

function view(entry: QueueEntry): QueueItemView {
  return {
    id: entry.id,
    title: entry.title,
    artist: entry.artist ?? null,
    loop: entry.loop,
    state: entry.state,
    progress: entry.progress ?? null,
    durationSeconds: entry.durationSeconds ?? null,
    error: entry.error ?? null,
  };
}

export function buildSnapshot(): Snapshot {
  const current = session.nowPlayingTrack;
  const ambience = session.ambienceLabel;
  const gains = session.allGains;

  return {
    connected: session.attached,
    channel: session.channel ?? null,
    music: {
      current: current ? view(current) : null,
      queue: session.queued.map(view),
      paused: session.musicPaused,
      repeat: session.repeat,
    },
    ambience: ambience ? { title: ambience } : null,
    sfx: session.activeSfx.map((layer) => ({ id: layer.id, title: layer.label })),
    // Sent as 0-100 so the UI never has to know about gain units.
    volumes: {
      music: Math.round(gains.music * 100),
      ambience: Math.round(gains.ambience * 100),
      sfx: Math.round(gains.sfx * 100),
    },
    storage: currentStorage(),
    problems: [...session.recentProblems],
  };
}
