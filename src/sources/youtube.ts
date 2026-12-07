import { execFile, spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { enforceCacheLimit } from '../audio/eviction.js';
import { dedupe } from './inflight.js';
import {
  addEntry,
  findById,
  findBySpotifyId,
  type ManifestEntry,
} from '../audio/manifest.js';
import { categoryDir, type Category } from '../audio/paths.js';

const run = promisify(execFile);

/**
 * YouTube resolution via yt-dlp.
 *
 * Everything is downloaded to disk rather than streamed. That is not just a cache:
 * YouTube's media URLs are signed and expire within hours, so a looping ambience bed
 * playing off a remote URL would die partway through a session. Playing from a local
 * file makes looping reliable, and has the side effect of making replays never touch
 * YouTube at all — which matters a great deal on a datacenter IP.
 */

/** Rejected above this. Long ambience beds are common, 10-hour videos are not welcome. */
export const MAX_DURATION_SECONDS = 3 * 60 * 60;

/**
 * Environment is read on every call, never captured at module scope.
 *
 * This module sits earlier in the import graph than config.ts, which is what loads
 * dotenv — so a module-level `process.env.X` here reads the value *before* .env has
 * been parsed and silently gets undefined. Reading lazily makes correctness
 * independent of import order.
 */

/** yt-dlp changes often; keep it updatable independently of this project. */
function ytdlpBinary(): string {
  return process.env.YTDLP_PATH?.trim() || 'yt-dlp';
}

/**
 * Optional path to a Netscape-format cookies.txt exported from a logged-in browser.
 *
 * This is the standard remedy for "Sign in to confirm you're not a bot", which is
 * common on datacenter IPs — a VPS looks like automated traffic to YouTube in a way
 * a home connection does not. Cookies make the request look like a signed-in user.
 *
 * The file contains live session cookies, so it is effectively account credentials:
 * keep it out of version control and readable only by the bot's user.
 */
function cookiesPath(): string | undefined {
  return process.env.YTDLP_COOKIES?.trim() || undefined;
}

function cookieArgs(): string[] {
  const path = cookiesPath();
  return path ? ['--cookies', path] : [];
}

const MAX_BUFFER = 32 * 1024 * 1024;

export class ResolveError extends Error {}

export interface ResolvedTrack {
  id: string;
  title: string;
  durationSeconds: number;
  /** Absolute path to the downloaded file. */
  path: string;
  /** Relative, extensionless name usable with the sound library. */
  name: string;
  /** True when served from a previous download. */
  cached: boolean;
}

interface YtDlpMetadata {
  id: string;
  title: string;
  duration?: number;
  is_live?: boolean;
  live_status?: string;
  extractor?: string;
}

export function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

/** Filesystem-safe, readable, and stable for a given title. */
function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'track'
  );
}

/**
 * Translates a yt-dlp failure into something a user can act on.
 *
 * Shared by the buffered metadata path and the streaming download path, so both
 * report the same diagnosis for the same underlying failure.
 */
function mapYtDlpError(stderr: string, code: string | undefined): ResolveError {
  if (code === 'ENOENT') {
    return new ResolveError(
      'yt-dlp is not installed or not on PATH. Install it (`winget install yt-dlp` ' +
        'or `pip install -U yt-dlp`), or set YTDLP_PATH in .env.',
    );
  }

  // Surface YouTube's own complaint rather than a generic failure — the
  // bot-detection message in particular is one you need to see verbatim.
  if (/Sign in to confirm|not a bot/i.test(stderr)) {
    return new ResolveError(
      cookiesPath()
        ? 'YouTube is still blocking this request despite the cookies file. The ' +
          'cookies may have expired — export a fresh cookies.txt and try again.'
        : 'YouTube is blocking this request as automated traffic, which is common ' +
          'on datacenter IPs. Set YTDLP_COOKIES to a cookies.txt exported from a ' +
          'logged-in browser — see README.md.',
    );
  }
  if (/Video unavailable|Private video|removed/i.test(stderr)) {
    return new ResolveError('That video is unavailable, private, or removed.');
  }

  /*
   * "Requested format is not available" reads like a problem with the format
   * selector, and it almost never is. Twice now it has meant something else
   * entirely: once a missing JavaScript runtime, once a yt-dlp five months old.
   * YouTube withholds every usable stream and yt-dlp reports the only thing it can
   * see, which is that nothing matched.
   */
  if (/Requested format is not available/i.test(stderr)) {
    const challenge = /n challenge|nsig|player API|EJS/i.test(stderr);
    return new ResolveError(
      'YouTube offered no usable audio for that video. Despite the wording this is ' +
        'rarely about the format setting. In order of likelihood: yt-dlp is out of ' +
        'date (`sudo yt-dlp -U`), the JavaScript runtime is missing or failing ' +
        '(`deno --version`), or the video itself is age-restricted or region-locked.' +
        (challenge ? ' The output mentions challenge solving, which points at the runtime.' : ''),
    );
  }

  return new ResolveError(
    `yt-dlp failed: ${stderr.split('\n').find(Boolean) ?? 'unknown error'}`,
  );
}

async function ytdlp(args: string[]): Promise<string> {
  try {
    const { stdout } = await run(ytdlpBinary(), args, { maxBuffer: MAX_BUFFER });
    return stdout;
  } catch (error) {
    throw mapYtDlpError(
      (error as { stderr?: string }).stderr ?? '',
      (error as { code?: string }).code,
    );
  }
}

/** Matches yt-dlp's per-line progress, e.g. `[download]  45.2% of 3.50MiB at ...`. */
const PROGRESS_LINE = /\[download\]\s+([\d.]+)%/;

/**
 * Runs a download, reporting progress as it goes.
 *
 * Uses spawn rather than execFile because progress must be read while the process
 * runs; a buffered call only yields output once the download has already finished,
 * which is precisely when the progress has stopped being interesting.
 */
function ytdlpDownload(
  args: readonly string[],
  onProgress?: (fraction: number) => void,
): Promise<void> {
  return new Promise((settle, fail) => {
    // --newline makes yt-dlp emit progress as discrete lines rather than rewriting
    // one line with carriage returns, which is unparseable from a stream.
    const child = spawn(ytdlpBinary(), ['--newline', '--progress', ...args], {
      windowsHide: true,
    });

    let stderr = '';
    let partial = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      partial += chunk;
      const lines = partial.split(/\r?\n/);
      // Whatever arrived without a terminating newline waits for the next chunk.
      partial = lines.pop() ?? '';

      for (const line of lines) {
        const match = PROGRESS_LINE.exec(line);
        if (match && onProgress) onProgress(Number(match[1]) / 100);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      fail(mapYtDlpError(stderr, (error as NodeJS.ErrnoException).code));
    });

    child.on('close', (code) => {
      if (code === 0) settle();
      else fail(mapYtDlpError(stderr, undefined));
    });
  });
}

async function fetchMetadata(url: string): Promise<YtDlpMetadata> {
  const stdout = await ytdlp([
    '--dump-single-json',
    '--no-playlist',
    '--no-warnings',
    '--format', 'bestaudio/best',
    ...cookieArgs(),
    url,
  ]);

  let parsed: YtDlpMetadata & { entries?: YtDlpMetadata[] };
  try {
    parsed = JSON.parse(stdout) as YtDlpMetadata & { entries?: YtDlpMetadata[] };
  } catch {
    throw new ResolveError('Could not read video metadata from yt-dlp.');
  }

  // `ytsearch1:` returns a playlist-shaped object rather than a single video, so
  // unwrap the first entry when searching.
  if (parsed.entries) {
    const first = parsed.entries[0];
    if (!first) {
      throw new ResolveError('No results found for that track on YouTube.');
    }
    return first;
  }

  return parsed;
}

function assertPlayable(metadata: YtDlpMetadata): void {
  // Live streams never end, so they cannot be downloaded to a file at all.
  if (metadata.is_live || metadata.live_status === 'is_live') {
    throw new ResolveError(
      'That is a live stream. Live sources are not supported — find a recorded ' +
        'version, or use a local file.',
    );
  }

  if (!metadata.duration) {
    throw new ResolveError('That video has no reported duration and cannot be downloaded.');
  }

  if (metadata.duration > MAX_DURATION_SECONDS) {
    const hours = (metadata.duration / 3600).toFixed(1);
    throw new ResolveError(
      `That video is ${hours}h long — the limit is ${MAX_DURATION_SECONDS / 3600}h.`,
    );
  }
}

/** Returns the cached file for a manifest entry, or undefined if it has vanished. */
async function fromCache(
  entry: ManifestEntry,
  category: Category,
): Promise<ResolvedTrack | undefined> {
  const absolute = path.join(categoryDir(category), path.basename(entry.file));
  const onDisk = await stat(absolute).catch(() => undefined);
  if (!onDisk) return undefined;

  return {
    id: entry.id,
    title: entry.title,
    durationSeconds: entry.durationSeconds,
    path: absolute,
    name: entry.file.replace(/\.[^.]+$/, ''),
    cached: true,
  };
}

/**
 * Downloads a URL into the given category, or returns the existing file if it has
 * already been fetched.
 */
export async function resolveUrl(
  url: string,
  category: Category,
  onProgress?: (fraction: number) => void,
): Promise<ResolvedTrack> {
  return dedupe(`url:${category}:${url}`, async () => {
    const metadata = await fetchMetadata(url);
    assertPlayable(metadata);

    const existing = await findById(metadata.id);
    if (existing) {
      const cached = await fromCache(existing, category);
      if (cached) return cached;
      // Manifest says we have it but the file is gone — fall through and re-download.
    }

    return download(metadata, category, url, undefined, onProgress);
  });
}

/**
 * Finds a track on YouTube by search and downloads the top result.
 *
 * Used for Spotify links, whose audio cannot be downloaded directly. The search is
 * resolved to a video id first and then downloaded by canonical URL, so the file
 * that lands is provably the one whose metadata we checked — searching twice could
 * otherwise return different results.
 */
export async function resolveSearch(
  query: string,
  category: Category,
  spotifyId?: string,
  onProgress?: (fraction: number) => void,
): Promise<ResolvedTrack> {
  return dedupe(`search:${category}:${query}`, () =>
    resolveSearchUncoordinated(query, category, spotifyId, onProgress),
  );
}

async function resolveSearchUncoordinated(
  query: string,
  category: Category,
  spotifyId?: string,
  onProgress?: (fraction: number) => void,
): Promise<ResolvedTrack> {
  if (spotifyId) {
    const known = await findBySpotifyId(spotifyId);
    if (known) {
      const cached = await fromCache(known, category);
      if (cached) return cached;
    }
  }

  const metadata = await fetchMetadata(`ytsearch1:${query}`);
  assertPlayable(metadata);

  const existing = await findById(metadata.id);
  if (existing) {
    const cached = await fromCache(existing, category);
    if (cached) {
      // Same video reached by a new route — record the alias so next time is instant.
      if (spotifyId && !existing.spotifyId) {
        await addEntry({ ...existing, spotifyId });
      }
      return cached;
    }
  }

  return download(
    metadata,
    category,
    `https://www.youtube.com/watch?v=${metadata.id}`,
    spotifyId,
    onProgress,
  );
}

async function download(
  metadata: YtDlpMetadata,
  category: Category,
  source: string,
  spotifyId?: string,
  onProgress?: (fraction: number) => void,
): Promise<ResolvedTrack> {
  const url = source;
  const base = `${slugify(metadata.title)}-${metadata.id}`;
  const outputTemplate = path.join(categoryDir(category), `${base}.%(ext)s`);

  await ytdlpDownload(
    [
      '--no-playlist',
      '--no-warnings',
      '--format', 'bestaudio/best',
      // Keep the source encoding; ffmpeg decodes it at play time. Transcoding here
      // would cost CPU and quality for no benefit.
      '--output', outputTemplate,
      ...cookieArgs(),
      url,
    ],
    onProgress,
  );

  // yt-dlp picks the extension, so find what actually landed.
  const directory = categoryDir(category);
  const { readdir } = await import('node:fs/promises');
  const files = await readdir(directory);
  const produced = files.find((file) => file.startsWith(`${base}.`));

  if (!produced) {
    throw new ResolveError('Download finished but no file was produced.');
  }

  const absolute = path.join(directory, produced);
  const info = await stat(absolute);
  const relative = `${category}/${produced}`;

  await addEntry({
    id: metadata.id,
    title: metadata.title,
    file: relative,
    category,
    bytes: info.size,
    durationSeconds: metadata.duration ?? 0,
    addedAt: new Date().toISOString(),
    // Count the download itself as a use, so a brand-new track isn't the first
    // thing evicted by its own arrival.
    lastPlayedAt: new Date().toISOString(),
    ...(spotifyId ? { spotifyId } : {}),
  });

  // Enforce the cap right after growth. Failure here must not fail the playback
  // the user actually asked for.
  await enforceCacheLimit().catch((error) => {
    console.error('Cache eviction failed:', error);
  });

  return {
    id: metadata.id,
    title: metadata.title,
    durationSeconds: metadata.duration ?? 0,
    path: absolute,
    name: relative.replace(/\.[^.]+$/, ''),
    cached: false,
  };
}

export type CookieStatus =
  | { configured: false }
  | { configured: true; path: string; readable: boolean };

/**
 * Reports cookie configuration for the startup diagnostic.
 *
 * A configured-but-missing file fails silently inside yt-dlp, surfacing much later
 * as a confusing bot-detection error — so it is worth catching at boot.
 */
export async function cookieStatus(): Promise<CookieStatus> {
  const path = cookiesPath();
  if (!path) return { configured: false };

  const { access } = await import('node:fs/promises');
  const readable = await access(path).then(
    () => true,
    () => false,
  );

  return { configured: true, path, readable };
}

/** Whether yt-dlp is reachable — used by the startup diagnostic. */
export async function ytdlpVersion(): Promise<string | undefined> {
  try {
    const { stdout } = await run(ytdlpBinary(), ['--version'], { maxBuffer: 1024 * 64 });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

// --- playlists ------------------------------------------------------------

export interface PlaylistItem {
  videoId: string;
  title: string;
  durationSeconds?: number;
}

/**
 * Whether a link should be treated as a playlist.
 *
 * A single video URL often carries `list=` too, because it was opened from within a
 * playlist. Treating that as a playlist would queue fifty tracks when the user
 * pasted one song, so a specific video always wins.
 */
export function isYouTubePlaylistUrl(input: string): boolean {
  const value = input.trim();
  if (!/youtube\.com|youtu\.be/i.test(value)) return false;
  if (!/[?&]list=/.test(value)) return false;
  return !/[?&]v=/.test(value);
}

interface FlatEntry {
  id?: string;
  title?: string;
  duration?: number | null;
}

/**
 * Lists a playlist's videos without extracting each one.
 *
 * --flat-playlist is the whole point: a normal extraction would run the full
 * per-video pipeline, including the JavaScript challenge, fifty times over.
 */
export async function resolveYouTubePlaylist(
  url: string,
  max: number,
): Promise<{ title: string; items: PlaylistItem[]; truncated: boolean }> {
  // One past the cap, so truncation is detectable rather than guessed at.
  const stdout = await ytdlp([
    '--flat-playlist',
    '--dump-single-json',
    '--no-warnings',
    '--playlist-items', `1-${max + 1}`,
    ...cookieArgs(),
    url,
  ]);

  let parsed: { title?: string; entries?: FlatEntry[] };
  try {
    parsed = JSON.parse(stdout) as { title?: string; entries?: FlatEntry[] };
  } catch {
    throw new ResolveError('Could not read that playlist from yt-dlp.');
  }

  const entries = parsed.entries ?? [];
  const items = entries
    .map((entry): PlaylistItem | undefined => {
      if (!entry.id || !entry.title) return undefined;
      // yt-dlp uses these placeholder titles for videos it cannot see.
      if (/^\[(private|deleted) video\]$/i.test(entry.title)) return undefined;
      return {
        videoId: entry.id,
        title: entry.title,
        durationSeconds: entry.duration ?? undefined,
      };
    })
    .filter((item): item is PlaylistItem => item !== undefined);

  if (items.length === 0) {
    throw new ResolveError(
      'That playlist has no playable videos — it may be private or empty.',
    );
  }

  return {
    title: parsed.title ?? 'YouTube playlist',
    items: items.slice(0, max),
    truncated: items.length > max,
  };
}
