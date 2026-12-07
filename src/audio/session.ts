import {
  AudioPlayer,
  createAudioPlayer,
  createAudioResource,
  NoSubscriberBehavior,
  StreamType,
  type VoiceConnection,
} from '@discordjs/voice';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Layer, type LayerKind } from './layer.js';
import { Mixer } from './mixer.js';
import { makeEntry, MusicQueue, type NewEntry, type QueueEntry } from './queue.js';

/**
 * Default gains, all below 1.0. Summing layers can overflow int16, and headroom is
 * what stops a sound effect over loud ambience from clipping.
 */
const DEFAULT_GAINS: Record<LayerKind, number> = {
  music: 0.7,
  ambience: 0.5,
  sfx: 0.8,
};

/** Ambience and music are single slots, so their layer ids are fixed. */
const AMBIENCE_ID = 'ambience';
const MUSIC_ID = 'music';

/** How many upcoming entries to resolve ahead of time. */
const PREFETCH_AHEAD = 1;

/**
 * Give up after this many entries fail in a row.
 *
 * Without it, a queue of fifty dead links would spin through every one of them in a
 * tight loop the moment playback started.
 */
const MAX_CONSECUTIVE_FAILURES = 3;

/** yt-dlp reports progress many times a second; each change broadcasts a snapshot. */
const PROGRESS_THROTTLE_MS = 700;

/**
 * A failure worth telling the user about.
 *
 * Kept because a failed entry is removed from the queue as the queue advances past
 * it — so without this the only trace of a broken link is a line in the journal,
 * which nobody running a game is watching.
 */
export interface SessionProblem {
  id: string;
  at: string;
  /** What was being loaded, so the message has a subject. */
  title: string;
  message: string;
}

/** Bounded: this is a recent-failures list, not a log. */
const MAX_PROBLEMS = 20;

export interface ResolvedEntry {
  name: string;
  path: string;
  /** The real title, once known — a search may land on something differently named. */
  title?: string;
  durationSeconds?: number;
}

/**
 * Turns a queue entry into a playable file.
 *
 * Injected rather than imported: the resolvers live in src/sources, which already
 * import audio/manifest and audio/eviction, and eviction imports this module. Taking
 * the dependency the other way would close that cycle.
 */
export type EntryResolver = (
  entry: QueueEntry,
  onProgress: (fraction: number) => void,
) => Promise<ResolvedEntry>;

/**
 * Owns the audio pipeline for the guild: one mixer, one player, one connection.
 * Single-guild by design (see PLAN.md), so this is a module-level singleton.
 *
 * Emits `change` after every mutation. That event is the seam the web UI hangs off:
 * the session has no idea a web server exists, and the web server never reaches into
 * the mixer. Both sides only know about state.
 */
export class AudioSession extends EventEmitter {
  private mixer = new Mixer();
  private readonly player: AudioPlayer;
  private connection: VoiceConnection | undefined;
  private channelName: string | undefined;
  private readonly gains: Record<LayerKind, number> = { ...DEFAULT_GAINS };

  /** Music is the only queued layer; ambience is a single replaceable slot. */
  private readonly queue = new MusicQueue();
  private current: QueueEntry | undefined;
  private resolver: EntryResolver | undefined;

  /** Held separately so it survives track changes. */
  private musicPausedFlag = false;

  /** Re-entrancy guard: advancing awaits resolution, and events keep arriving. */
  private advancing = false;

  private lastProgressEmit = 0;

  private problems: SessionProblem[] = [];

  constructor() {
    super();

    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });

    this.player.on('error', (error) => {
      console.error('Audio player error:', error);
      this.recordProblem('Playback', error.message);
    });

    this.watchMixer();
  }

  /** Wired at startup by src/sources/resolver.ts. */
  setResolver(resolver: EntryResolver): void {
    this.resolver = resolver;
  }

  private changed(): void {
    this.emit('change');
  }

  private recordProblem(title: string, message: string): void {
    this.problems.unshift({
      id: randomUUID(),
      at: new Date().toISOString(),
      title,
      message,
    });
    this.problems = this.problems.slice(0, MAX_PROBLEMS);
    this.changed();
  }

  get recentProblems(): readonly SessionProblem[] {
    return [...this.problems];
  }

  dismissProblem(id: string): boolean {
    const before = this.problems.length;
    this.problems = this.problems.filter((problem) => problem.id !== id);
    if (this.problems.length === before) return false;
    this.changed();
    return true;
  }

  clearProblems(): number {
    const removed = this.problems.length;
    this.problems = [];
    if (removed > 0) this.changed();
    return removed;
  }

  /**
   * Advancing the queue is driven by the mixer's layerFinished event rather than
   * polling, so the next track starts the same frame the last one ends.
   */
  private watchMixer(): void {
    this.mixer.on('layerFinished', (layer: Layer) => {
      if (layer.kind === 'music') {
        const finished = this.current;
        this.current = undefined;
        void this.advance(finished);
      }
      // Effects ending also changes what the UI should show.
      this.changed();
    });
  }

  attach(connection: VoiceConnection, channelName?: string): void {
    if (this.connection === connection) {
      if (channelName) this.channelName = channelName;
      return;
    }

    this.connection = connection;
    this.channelName = channelName;

    // A fresh mixer per attach: the previous one may have been consumed or ended.
    this.mixer.destroyAll();
    this.mixer.removeAllListeners('layerFinished');
    this.mixer = new Mixer();
    this.watchMixer();

    const resource = createAudioResource(this.mixer, {
      // Raw PCM — @discordjs/voice handles Opus encoding. Inline volume is off:
      // the mixer already applies per-layer gain.
      inputType: StreamType.Raw,
    });

    this.player.play(resource);
    connection.subscribe(this.player);

    // Layers belonged to the mixer that was just replaced, so whatever should be
    // playing has to be re-established. This also covers tracks queued before the
    // bot was summoned, and a reconnect after Discord moved voice servers.
    if (this.current?.path) {
      this.startLayer(this.current);
    } else if (!this.current) {
      void this.advance();
    }
    // A current entry still resolving needs nothing: the advance() awaiting it will
    // start its layer on the new mixer when it completes.

    this.changed();
  }

  get attached(): boolean {
    return this.connection !== undefined;
  }

  get channel(): string | undefined {
    return this.channelName;
  }

  // --- Ambience: single slot, always looping -------------------------------

  playAmbience(filePath: string, label: string): void {
    this.mixer.add(
      new Layer({
        id: AMBIENCE_ID,
        kind: 'ambience',
        label,
        filePath,
        loop: true,
        gain: this.gains.ambience,
      }),
    );
    this.changed();
  }

  stopAmbience(): boolean {
    const stopped = this.mixer.remove(AMBIENCE_ID);
    if (stopped) this.changed();
    return stopped;
  }

  get ambienceLabel(): string | undefined {
    return this.mixer.active.find((layer) => layer.kind === 'ambience')?.label;
  }

  // --- Music: queued, resolved just-in-time --------------------------------

  /**
   * Queues a track. Starts immediately when nothing is playing, otherwise waits its
   * turn. Returns the 1-based position, where 0 means it started now.
   */
  enqueue(input: NewEntry): { position: number; entry: QueueEntry } {
    const entry = makeEntry(input);

    // Starting a layer with no connection would play into nothing, and attach()
    // rebuilds the mixer anyway — so without voice the entry simply waits.
    if (!this.current && this.attached) {
      void this.advanceTo(entry);
      return { position: 0, entry };
    }

    const position = this.queue.add(entry);
    this.changed();
    // Resolve ahead now rather than waiting for the next advance(): otherwise a
    // track queued while something plays stays unresolved until it is needed, and
    // the gap it was meant to hide happens anyway.
    void this.prefetch();
    return { position, entry };
  }

  /** Bulk add, for playlist imports. Nothing is resolved here. */
  enqueueMany(inputs: readonly NewEntry[]): { added: number; startedFirst: boolean } {
    const entries = inputs.map(makeEntry);
    if (entries.length === 0) return { added: 0, startedFirst: false };

    let startedFirst = false;
    let rest = entries;

    if (!this.current && this.attached) {
      const [first, ...remaining] = entries;
      rest = remaining;
      startedFirst = true;
      this.queue.addMany(rest);
      void this.advanceTo(first!);
    } else {
      this.queue.addMany(rest);
      this.changed();
      void this.prefetch();
    }

    return { added: entries.length, startedFirst };
  }

  /** Starts one entry directly, resolving it first if needed. */
  private async advanceTo(entry: QueueEntry): Promise<void> {
    // Append then promote: the entry is new, so it has to be in the queue before
    // it can be moved to the front for advance() to take it.
    this.queue.add(entry);
    this.queue.promote(entry.id);
    await this.advance();
  }

  /**
   * Pulls the next entry, resolving it if it has no file yet, and starts it.
   *
   * `finished` is the entry that just ended, so repeat can put it back.
   */
  private async advance(finished?: QueueEntry): Promise<void> {
    if (this.advancing) return;
    this.advancing = true;

    try {
      this.mixer.remove(MUSIC_ID);

      if (this.queue.repeat && finished) {
        this.queue.add(resetForReplay(finished));
      }

      let failures = 0;

      for (;;) {
        const next = this.queue.take();
        if (!next) {
          this.current = undefined;
          this.changed();
          return;
        }

        this.current = next;
        this.changed();

        if (!next.path) {
          const ok = await this.resolveEntry(next);
          if (!ok) {
            failures += 1;
            if (failures >= MAX_CONSECUTIVE_FAILURES) {
              console.error(
                `Giving up after ${failures} consecutive resolution failures.`,
              );
              this.current = undefined;
              this.changed();
              return;
            }
            continue;
          }
        }

        this.startLayer(next);
        this.changed();
        void this.prefetch();
        return;
      }
    } finally {
      this.advancing = false;
    }
  }

  private startLayer(entry: QueueEntry): void {
    entry.state = 'ready';
    this.mixer.add(
      new Layer({
        id: MUSIC_ID,
        kind: 'music',
        label: entry.title,
        filePath: entry.path!,
        // A looping track never finishes, so the queue intentionally stalls on it
        // until skipped — that is what "loop this one" means.
        loop: entry.loop,
        gain: this.gains.music,
      }),
    );

    // Pause is a property of the layer, so it has to be reapplied to each new one.
    if (this.musicPausedFlag) this.mixer.setKindPaused('music', true);
  }

  private async resolveEntry(entry: QueueEntry): Promise<boolean> {
    if (entry.path) return true;

    if (!this.resolver) {
      entry.state = 'failed';
      entry.error = 'No resolver configured.';
      this.changed();
      return false;
    }

    entry.state = 'resolving';
    entry.progress = 0;
    this.changed();

    try {
      const resolved = await this.resolver(entry, (fraction) => {
        entry.progress = Math.max(0, Math.min(1, fraction));
        // Throttled: progress arrives many times a second and every change
        // broadcasts a full snapshot to every connected browser.
        const now = Date.now();
        if (now - this.lastProgressEmit >= PROGRESS_THROTTLE_MS) {
          this.lastProgressEmit = now;
          this.changed();
        }
      });

      entry.name = resolved.name;
      entry.path = resolved.path;
      if (resolved.title) entry.title = resolved.title;
      entry.durationSeconds = resolved.durationSeconds;
      entry.state = 'ready';
      entry.progress = undefined;
      entry.error = undefined;
      this.changed();
      return true;
    } catch (error) {
      entry.state = 'failed';
      entry.progress = undefined;
      entry.error = error instanceof Error ? error.message : 'Could not load that track.';
      console.error(`Failed to resolve "${entry.title}":`, entry.error);
      // Surfaced separately from the entry, which is about to be dropped from the
      // queue — otherwise the failure would disappear along with it.
      this.recordProblem(entry.title, entry.error);
      this.changed();
      return false;
    }
  }

  /** Resolves a little ahead so the next track starts without a gap. */
  private async prefetch(): Promise<void> {
    for (const entry of this.queue.unresolved(PREFETCH_AHEAD)) {
      void this.resolveEntry(entry);
    }
  }

  /** Ends the current track and moves on. Returns what was skipped. */
  skip(): QueueEntry | undefined {
    const skipped = this.current;
    if (!skipped) return undefined;

    this.current = undefined;
    void this.advance(skipped);
    return skipped;
  }

  /** Jumps straight to a queued entry, discarding nothing else. */
  playNow(id: string): QueueEntry | undefined {
    const entry = this.queue.find(id);
    if (!entry) return undefined;

    this.queue.promote(id);
    this.current = undefined;
    void this.advance();
    return entry;
  }

  removeFromQueue(id: string): QueueEntry | undefined {
    const removed = this.queue.remove(id);
    if (removed) this.changed();
    return removed;
  }

  /** Empties the pending queue but leaves the current track playing. */
  clearQueue(): number {
    const removed = this.queue.clear();
    if (removed > 0) this.changed();
    return removed;
  }

  shuffleQueue(): number {
    const count = this.queue.shuffle();
    if (count > 0) this.changed();
    return count;
  }

  moveInQueue(id: string, toIndex: number): boolean {
    const moved = this.queue.move(id, toIndex);
    if (moved) this.changed();
    return moved;
  }

  setRepeat(repeat: boolean): void {
    this.queue.repeat = repeat;
    this.changed();
  }

  get repeat(): boolean {
    return this.queue.repeat;
  }

  setMusicPaused(paused: boolean): boolean {
    if (this.musicPausedFlag === paused) return false;
    this.musicPausedFlag = paused;
    this.mixer.setKindPaused('music', paused);
    this.changed();
    return true;
  }

  get musicPaused(): boolean {
    return this.musicPausedFlag;
  }

  stopMusic(): boolean {
    const wasPlaying = this.current !== undefined || this.queue.size > 0;
    this.mixer.remove(MUSIC_ID);
    this.current = undefined;
    this.queue.clear();
    this.musicPausedFlag = false;
    if (wasPlaying) this.changed();
    return wasPlaying;
  }

  stopSfx(): number {
    const count = this.mixer.removeKind('sfx');
    if (count > 0) this.changed();
    return count;
  }

  get nowPlayingTrack(): QueueEntry | undefined {
    return this.current;
  }

  get queued(): readonly QueueEntry[] {
    return this.queue.list();
  }

  // --- SFX: many, fire and forget ------------------------------------------

  playSfx(filePath: string, label: string): void {
    this.mixer.add(
      new Layer({
        id: `sfx:${randomUUID()}`,
        kind: 'sfx',
        label,
        filePath,
        gain: this.gains.sfx,
      }),
    );
    this.changed();
  }

  /**
   * Files currently being read by an ffmpeg process.
   *
   * Cache eviction consults this so it never deletes a track mid-playback. On Linux
   * an unlinked open file keeps working until the handle closes, but a looping
   * ambience bed would then vanish on restart with no obvious cause.
   */
  get activeFilePaths(): Set<string> {
    return new Set(this.mixer.active.map((layer) => layer.filePath));
  }

  get activeSfx(): { id: string; label: string }[] {
    return this.mixer.active
      .filter((layer) => layer.kind === 'sfx')
      .map((layer) => ({ id: layer.id, label: layer.label }));
  }

  // --- Levels ---------------------------------------------------------------

  /** `gain` is 0..1. Applies to current and future layers of that kind. */
  setGain(kind: LayerKind, gain: number): void {
    this.gains[kind] = gain;
    this.mixer.setKindGain(kind, gain);
    this.changed();
  }

  getGain(kind: LayerKind): number {
    return this.gains[kind];
  }

  get allGains(): Record<LayerKind, number> {
    return { ...this.gains };
  }

  /** Every active layer — also what `/nowplaying` renders. */
  get nowPlaying(): { kind: LayerKind; label: string; gain: number }[] {
    return this.mixer.active.map((layer) => ({
      kind: layer.kind,
      label: layer.label,
      gain: layer.gain,
    }));
  }

  /** Stops everything and releases every ffmpeg process. */
  destroy(): void {
    this.player.stop(true);
    this.mixer.destroyAll();
    this.queue.clear();
    this.current = undefined;
    this.musicPausedFlag = false;
    this.connection = undefined;
    this.channelName = undefined;
    this.changed();
  }
}

/** Keeps the cached file so a repeat does not re-download, but clears transient state. */
function resetForReplay(entry: QueueEntry): QueueEntry {
  return {
    ...entry,
    state: entry.path ? 'ready' : 'pending',
    progress: undefined,
    error: undefined,
  };
}

export const session = new AudioSession();
