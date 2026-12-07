import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { deleteSound, findSound, listSounds } from '../audio/library.js';
import type { LayerKind } from '../audio/layer.js';
import type { Category } from '../audio/paths.js';
import { session } from '../audio/session.js';
import { webPublicUrl } from '../config.js';
import { buildSnapshot } from '../state/snapshot.js';
import { refresh as refreshStorage } from '../state/storage-state.js';
import { ResolveError } from '../sources/youtube.js';
import {
  buildMusicEntry,
  buildPlaylistEntries,
  isPlaylistUrl,
} from '../sources/entries.js';
import { resolveForWeb } from './playback.js';
import {
  allowAttempt,
  checkPassword,
  clearAttempts,
  clearCookieHeader,
  cookieHeader,
  readSessionId,
  signSessionId,
  type AuthConfig,
} from './auth.js';
import {
  authorizeUrl,
  beginState,
  consumeState,
  exchangeCode,
  fetchProfile,
  OAuthError,
  type OAuthSettings,
} from './oauth.js';
import { DirectoryError, searchGuildMembers } from './directory.js';
import { LogsUnavailable, recentLogs, systemLogs } from './logs.js';
import {
  createSession,
  destroySession,
  destroySessionsFor,
  getSession,
} from './sessions.js';
import {
  findUser,
  isAdmin,
  isAllowed,
  isBootstrapAdmin,
  addAllowed,
  listUsers,
  recordLogin,
  remainingAdmins,
  removeUser,
  setAdmin,
  setStatus,
} from './users.js';

export interface WebConfig extends AuthConfig {
  port: number;
  /** Interface to bind. Loopback in production, since Caddy fronts it. */
  host: string;
  /** Set when served behind HTTPS, so the session cookie gets the Secure flag. */
  secure: boolean;
  /** Present once Discord sign-in is configured. */
  oauth?: OAuthSettings;
  /** Whether the shared password is still accepted. */
  allowPassword: boolean;
}

/** The pseudo-user a shared-password login belongs to. */
const PASSWORD_USER = 'shared-password';

const STATIC_DIR = path.resolve(process.cwd(), 'web');

export function startWebServer(config: WebConfig): Server {
  const app = express();
  app.use(express.json({ limit: '16kb' }));

  // Behind a reverse proxy (Caddy, Cloudflare Tunnel), req.ip must come from
  // X-Forwarded-For or every client shares the proxy's address and rate limiting
  // becomes useless.
  //
  // Trust exactly one hop, not `true`. Trusting all hops takes the leftmost XFF
  // entry, which the client controls — so an attacker could send a fresh fake IP on
  // every request and never hit the login rate limit at all. One hop uses the value
  // your own proxy appended.
  app.set('trust proxy', 1);

  /**
   * Resolves the cookie to a user, checking the allowlist on every request.
   *
   * Re-checking rather than trusting the session is what makes revocation take
   * effect immediately: removing someone kills their sessions, but even a session
   * that somehow survived would fail here on the next click.
   */
  const resolveUser = async (
    request: Request,
  ): Promise<{ id: string; admin: boolean } | undefined> => {
    const sessionId = readSessionId(request, config.secret);
    if (!sessionId) return undefined;

    const session = await getSession(sessionId);
    if (!session) return undefined;

    if (session.userId === PASSWORD_USER) {
      // A shared-password session is only as valid as the password still being
      // accepted; turning it off logs those sessions out.
      return config.allowPassword ? { id: PASSWORD_USER, admin: true } : undefined;
    }

    if (!(await isAllowed(session.userId))) return undefined;
    return { id: session.userId, admin: await isAdmin(session.userId) };
  };

  const requireAuth = (
    request: Request,
    response: Response,
    next: NextFunction,
  ): void => {
    void resolveUser(request).then((user) => {
      if (user) {
        // Handed to later routes so admin checks need no second lookup.
        (request as Request & { user?: typeof user }).user = user;
        next();
        return;
      }
      response.status(401).json({ error: 'Not authenticated.' });
    });
  };

  // --- auth ---------------------------------------------------------------

  app.post('/api/login', async (request, response) => {
    const ip = request.ip ?? 'unknown';

    if (!allowAttempt(ip)) {
      response.status(429).json({ error: 'Too many attempts. Try again later.' });
      return;
    }

    if (!config.allowPassword) {
      response
        .status(403)
        .json({ error: 'Password sign-in is disabled. Sign in with Discord.' });
      return;
    }

    const supplied = String((request.body as { password?: unknown })?.password ?? '');

    if (!checkPassword(supplied, config)) {
      response.status(401).json({ error: 'Incorrect password.' });
      return;
    }

    clearAttempts(ip);
    const sessionId = await createSession(PASSWORD_USER);
    response.setHeader(
      'Set-Cookie',
      cookieHeader(signSessionId(sessionId, config.secret), config.secure),
    );
    response.json({ ok: true });
  });

  app.post('/api/logout', async (request, response) => {
    // Clearing only the cookie would leave the session usable by anyone who had
    // captured it, so the record goes too.
    await destroySession(readSessionId(request, config.secret));
    response.setHeader('Set-Cookie', clearCookieHeader());
    response.json({ ok: true });
  });

  app.get('/api/session', async (request, response) => {
    const user = await resolveUser(request);
    const sessionId = readSessionId(request, config.secret);
    const session = sessionId ? await getSession(sessionId) : undefined;

    // A signed-in user who is not allowed is "pending", not "logged out" — the
    // difference is what lets the page say "waiting for approval" instead of
    // bouncing them back to a login screen they just completed.
    const pending =
      !user && session !== undefined && session.userId !== PASSWORD_USER;

    // The name is for the "waiting for approval" page, which otherwise cannot say
    // who it thinks you are.
    const record =
      session && session.userId !== PASSWORD_USER
        ? await findUser(session.userId)
        : undefined;

    response.json({
      authenticated: user !== undefined,
      pending,
      admin: user?.admin ?? false,
      user: record ? { id: record.id, username: record.username } : null,
      methods: {
        password: config.allowPassword,
        discord: config.oauth !== undefined,
      },
    });
  });

  // --- Discord sign-in ----------------------------------------------------

  if (config.oauth) {
    const oauth = config.oauth;

    app.get('/auth/discord', (_request, response) => {
      response.redirect(authorizeUrl(oauth, beginState()));
    });

    app.get('/auth/discord/callback', async (request, response) => {
      const code = typeof request.query.code === 'string' ? request.query.code : '';
      const state = typeof request.query.state === 'string' ? request.query.state : '';

      // Single-use state ties this callback to the browser that started the flow.
      // Without it, a crafted callback could make a victim adopt an attacker's
      // session.
      if (!consumeState(state)) {
        response.status(400).send('Sign-in expired or was not started here. Try again.');
        return;
      }
      if (!code) {
        response.status(400).send('Discord did not return an authorization code.');
        return;
      }

      try {
        const profile = await fetchProfile(await exchangeCode(oauth, code));
        const user = await recordLogin(profile.id, profile.globalName ?? profile.username);

        // A session is issued even when pending, so the page can tell them they
        // are awaiting approval rather than silently failing to log in.
        const sessionId = await createSession(user.id);
        response.setHeader(
          'Set-Cookie',
          cookieHeader(signSessionId(sessionId, config.secret), config.secure),
        );
        response.redirect('/');
      } catch (error) {
        const message =
          error instanceof OAuthError ? error.message : 'Discord sign-in failed.';
        if (!(error instanceof OAuthError)) console.error('OAuth callback failed:', error);
        response.status(502).send(message);
      }
    });
  }

  // --- access management (admins only) ------------------------------------

  type Caller = { id: string; admin: boolean };
  const callerOf = (request: Request): Caller =>
    (request as Request & { user?: Caller }).user ?? { id: '', admin: false };

  const requireAdmin = (
    request: Request,
    response: Response,
    next: NextFunction,
  ): void => {
    if (callerOf(request).admin) {
      next();
      return;
    }
    response.status(403).json({ error: 'Administrators only.' });
  };

  app.get('/api/admin/users', requireAuth, requireAdmin, async (_request, response) => {
    const all = await listUsers();
    response.json({
      users: all.map((user) => ({
        id: user.id,
        username: user.username,
        status: user.status,
        admin: user.admin || isBootstrapAdmin(user.id),
        // Flagged so the UI can explain why some admins have no demote button.
        locked: isBootstrapAdmin(user.id),
        requestedAt: user.requestedAt,
        lastSeenAt: user.lastSeenAt ?? null,
      })),
    });
  });

  /** Shared validation for every route that acts on another account. */
  const targetOf = async (
    request: Request,
    response: Response,
  ): Promise<string | undefined> => {
    const id = (request.body as { id?: unknown }).id;
    if (typeof id !== 'string' || id.length === 0) {
      response.status(400).json({ error: 'Missing user id.' });
      return undefined;
    }
    if (!(await findUser(id))) {
      response.status(404).json({ error: 'No such user.' });
      return undefined;
    }
    return id;
  };

  app.get('/api/admin/logs', requireAuth, requireAdmin, async (request, response) => {
    const limit = Number(request.query.limit ?? 200);
    const safeLimit = Number.isFinite(limit) ? limit : 200;

    // The journal is opt-in: it needs a subprocess, so the cheap in-process buffer
    // is what loads by default.
    if (request.query.source === 'system') {
      try {
        response.json({ source: 'system', lines: await systemLogs(safeLimit) });
      } catch (error) {
        response.status(error instanceof LogsUnavailable ? 503 : 500).json({
          error: error instanceof LogsUnavailable ? error.message : 'Could not read logs.',
        });
      }
      return;
    }

    response.json({ source: 'app', lines: recentLogs(safeLimit) });
  });

  app.get('/api/admin/search', requireAuth, requireAdmin, async (request, response) => {
    const query = typeof request.query.q === 'string' ? request.query.q : '';
    if (query.trim().length < 2) {
      // Below two characters the search returns most of the guild, which is noise
      // rather than a result.
      response.json({ matches: [] });
      return;
    }

    try {
      const matches = await searchGuildMembers(query);
      const known = await listUsers();

      response.json({
        matches: matches.map((match) => ({
          ...match,
          // Lets the picker show "already has access" instead of offering a
          // button that would be a no-op.
          status: known.find((user) => user.id === match.id)?.status ?? null,
        })),
      });
    } catch (error) {
      response
        .status(error instanceof DirectoryError ? 502 : 500)
        .json({ error: error instanceof DirectoryError ? error.message : 'Search failed.' });
    }
  });

  app.post('/api/admin/add', requireAuth, requireAdmin, async (request, response) => {
    const body = request.body as { id?: unknown; username?: unknown };
    if (typeof body.id !== 'string' || body.id.length === 0) {
      response.status(400).json({ error: 'Missing user id.' });
      return;
    }

    // The name is only a label; it is refreshed from Discord on their first login.
    const username =
      typeof body.username === 'string' && body.username.length > 0
        ? body.username
        : body.id;

    const user = await addAllowed(body.id, username, callerOf(request).id);
    response.json({ ok: true, username: user.username });
  });

  app.post('/api/admin/approve', requireAuth, requireAdmin, async (request, response) => {
    const id = await targetOf(request, response);
    if (!id) return;

    const user = await setStatus(id, 'allowed', callerOf(request).id);
    response.json({ ok: true, username: user?.username });
  });

  app.post('/api/admin/deny', requireAuth, requireAdmin, async (request, response) => {
    const id = await targetOf(request, response);
    if (!id) return;

    const caller = callerOf(request);
    if (id === caller.id) {
      response.status(400).json({ error: 'You cannot revoke your own access.' });
      return;
    }
    if ((await remainingAdmins(id)) < 1) {
      response.status(400).json({ error: 'That would leave the panel with no administrator.' });
      return;
    }

    const user = await setStatus(id, 'denied', caller.id);
    // Revoking is meaningless if their open tabs keep working.
    await destroySessionsFor(id);
    response.json({ ok: true, username: user?.username });
  });

  app.post('/api/admin/remove', requireAuth, requireAdmin, async (request, response) => {
    const id = await targetOf(request, response);
    if (!id) return;

    const caller = callerOf(request);
    if (id === caller.id) {
      response.status(400).json({ error: 'You cannot remove yourself.' });
      return;
    }
    if ((await remainingAdmins(id)) < 1) {
      response.status(400).json({ error: 'That would leave the panel with no administrator.' });
      return;
    }

    await removeUser(id);
    await destroySessionsFor(id);
    response.json({ ok: true });
  });

  app.post('/api/admin/admin', requireAuth, requireAdmin, async (request, response) => {
    const id = await targetOf(request, response);
    if (!id) return;

    const admin = Boolean((request.body as { admin?: unknown }).admin);
    const caller = callerOf(request);

    if (!admin) {
      if (id === caller.id) {
        response.status(400).json({ error: 'You cannot remove your own admin rights.' });
        return;
      }
      if ((await remainingAdmins(id)) < 1) {
        response.status(400).json({ error: 'That would leave the panel with no administrator.' });
        return;
      }
      if (isBootstrapAdmin(id)) {
        response.status(400).json({
          error: 'That account is an admin via WEB_ADMINS; change the environment instead.',
        });
        return;
      }
    }

    const user = await setAdmin(id, admin);
    response.json({ ok: true, username: user?.username, admin: user?.admin });
  });

  // --- state --------------------------------------------------------------

  app.get('/api/state', requireAuth, (_request, response) => {
    response.json(buildSnapshot());
  });

  app.get('/api/library', requireAuth, async (request, response) => {
    const category = request.query.category === 'sfx' ? 'sfx' : 'tracks';
    const sounds = await listSounds(category);
    response.json(
      sounds.map((sound) => ({ name: sound.name, title: sound.title })),
    );
  });

  // --- controls -----------------------------------------------------------

  /**
   * Every control needs the bot to already be in a voice channel. The web UI has no
   * "caller" whose channel it could join, so summoning stays a Discord-side action.
   */
  const requireVoice = (response: Response): boolean => {
    if (session.attached) return true;
    response.status(409).json({ error: 'The bot is not in a voice channel. Use /summon.' });
    return false;
  };

  // No voice guard: queueing is useful before the bot is summoned, and it is how
  // you get tracks onto disk ahead of a session. Playback starts on /summon.
  /**
   * Deletes a sound from disk. Admin-only and irreversible.
   *
   * Gated above ordinary access on purpose: anyone allowed in can play audio, but
   * removing somebody's curated library is a different order of consequence.
   */
  app.post('/api/library/delete', requireAuth, requireAdmin, async (request, response) => {
    const body = request.body as { category?: unknown; name?: unknown };
    const category: Category = body.category === 'sfx' ? 'sfx' : 'tracks';

    if (typeof body.name !== 'string' || body.name.length === 0) {
      response.status(400).json({ error: 'Missing sound name.' });
      return;
    }

    // Refusing while it is playing avoids deleting a file an ffmpeg process is
    // mid-read of — the same reason cache eviction skips active files.
    const sound = await findSound(category, body.name);
    if (sound && session.activeFilePaths.has(sound.path)) {
      response.status(409).json({
        error: 'That track is playing right now. Stop it first.',
      });
      return;
    }

    const deleted = await deleteSound(category, body.name);
    if (!deleted) {
      response.status(404).json({ error: 'No such sound.' });
      return;
    }

    // The reading is now stale by exactly the size of what was removed.
    void refreshStorage();
    response.json({ ok: true, title: deleted.title, bytes: deleted.bytes });
  });

  app.post('/api/play', requireAuth, async (request, response) => {
    const body = request.body as { name?: string; loop?: boolean };
    if (!body.name) {
      response.status(400).json({ error: 'Missing track name.' });
      return;
    }

    try {
      if (isPlaylistUrl(body.name)) {
        const imported = await buildPlaylistEntries(body.name);
        const { added, startedFirst } = session.enqueueMany(imported.entries);
        response.json({
          ok: true,
          playlist: true,
          added,
          label: imported.label,
          truncated: imported.truncated,
          startedFirst,
        });
        return;
      }

      const built = await buildMusicEntry(body.name, Boolean(body.loop));
      const { position, entry } = session.enqueue(built);
      response.json({ ok: true, position, id: entry.id, title: entry.title });
    } catch (error) {
      response
        .status(error instanceof ResolveError ? 400 : 500)
        .json({ error: error instanceof ResolveError ? error.message : 'Playback failed.' });
    }
  });

  app.post('/api/ambience', requireAuth, async (request, response) => {
    if (!requireVoice(response)) return;

    const body = request.body as { name?: string; stop?: boolean };

    if (body.stop) {
      session.stopAmbience();
      response.json({ ok: true });
      return;
    }

    if (!body.name) {
      response.status(400).json({ error: 'Missing sound name.' });
      return;
    }

    try {
      const sound = await resolveForWeb('tracks', body.name);
      session.playAmbience(sound.path, sound.title);
      response.json({ ok: true });
    } catch (error) {
      response
        .status(error instanceof ResolveError ? 400 : 500)
        .json({ error: error instanceof ResolveError ? error.message : 'Playback failed.' });
    }
  });

  app.post('/api/sfx', requireAuth, async (request, response) => {
    if (!requireVoice(response)) return;

    const body = request.body as { name?: string };
    if (!body.name) {
      response.status(400).json({ error: 'Missing sound name.' });
      return;
    }

    try {
      const sound = await resolveForWeb('sfx', body.name);
      session.playSfx(sound.path, sound.title);
      response.json({ ok: true });
    } catch (error) {
      response
        .status(error instanceof ResolveError ? 400 : 500)
        .json({ error: error instanceof ResolveError ? error.message : 'Playback failed.' });
    }
  });

  app.post('/api/skip', requireAuth, (_request, response) => {
    const skipped = session.skip();
    response.json({ ok: true, skipped: skipped?.title ?? null });
  });

  app.post('/api/pause', requireAuth, (request, response) => {
    const paused = Boolean((request.body as { paused?: unknown }).paused);
    const changed = session.setMusicPaused(paused);
    response.json({ ok: true, paused: session.musicPaused, changed });
  });

  // --- queue manipulation -------------------------------------------------
  // Entries are addressed by their stable id rather than position: the queue can
  // advance between the browser rendering a row and the click arriving, and an
  // index would then act on whatever had shifted into that slot.

  const requireId = (request: Request, response: Response): string | undefined => {
    const id = (request.body as { id?: unknown }).id;
    if (typeof id !== 'string' || id.length === 0) {
      response.status(400).json({ error: 'Missing entry id.' });
      return undefined;
    }
    return id;
  };

  app.post('/api/queue/remove', requireAuth, (request, response) => {
    const id = requireId(request, response);
    if (!id) return;

    const removed = session.removeFromQueue(id);
    if (!removed) {
      response.status(404).json({ error: 'That track is no longer in the queue.' });
      return;
    }
    response.json({ ok: true, title: removed.title });
  });

  app.post('/api/queue/playnow', requireAuth, (request, response) => {
    if (!requireVoice(response)) return;
    const id = requireId(request, response);
    if (!id) return;

    const entry = session.playNow(id);
    if (!entry) {
      response.status(404).json({ error: 'That track is no longer in the queue.' });
      return;
    }
    response.json({ ok: true, title: entry.title });
  });

  app.post('/api/queue/move', requireAuth, (request, response) => {
    const id = requireId(request, response);
    if (!id) return;

    const index = Number((request.body as { index?: unknown }).index);
    if (!Number.isInteger(index) || index < 0) {
      response.status(400).json({ error: 'index must be a non-negative integer.' });
      return;
    }

    if (!session.moveInQueue(id, index)) {
      response.status(404).json({ error: 'That track is no longer in the queue.' });
      return;
    }
    response.json({ ok: true });
  });

  app.post('/api/queue/shuffle', requireAuth, (_request, response) => {
    response.json({ ok: true, count: session.shuffleQueue() });
  });

  app.post('/api/queue/clear', requireAuth, (_request, response) => {
    response.json({ ok: true, removed: session.clearQueue() });
  });

  app.post('/api/queue/repeat', requireAuth, (request, response) => {
    const repeat = Boolean((request.body as { repeat?: unknown }).repeat);
    session.setRepeat(repeat);
    response.json({ ok: true, repeat: session.repeat });
  });

  app.post('/api/stop', requireAuth, (request, response) => {
    const layer = (request.body as { layer?: string }).layer ?? 'all';

    if (layer === 'music') session.stopMusic();
    else if (layer === 'ambience') session.stopAmbience();
    else if (layer === 'sfx') session.stopSfx();
    else {
      session.stopMusic();
      session.stopAmbience();
      session.stopSfx();
    }

    response.json({ ok: true });
  });

  app.post('/api/problems/dismiss', requireAuth, (request, response) => {
    const id = (request.body as { id?: unknown }).id;
    if (typeof id !== 'string') {
      response.status(400).json({ error: 'Missing problem id.' });
      return;
    }
    response.json({ ok: true, dismissed: session.dismissProblem(id) });
  });

  app.post('/api/problems/clear', requireAuth, (_request, response) => {
    response.json({ ok: true, removed: session.clearProblems() });
  });

  app.post('/api/volume', requireAuth, (request, response) => {
    const body = request.body as { layer?: string; level?: number };
    const layer = body.layer as LayerKind | undefined;
    const level = Number(body.level);

    if (!layer || !['music', 'ambience', 'sfx'].includes(layer)) {
      response.status(400).json({ error: 'Unknown layer.' });
      return;
    }
    if (!Number.isFinite(level) || level < 0 || level > 100) {
      response.status(400).json({ error: 'Level must be 0-100.' });
      return;
    }

    session.setGain(layer, level / 100);
    response.json({ ok: true });
  });

  // --- static + websocket -------------------------------------------------

  app.use(express.static(STATIC_DIR));

  const server = createServer(app);

  // noServer so the upgrade can be rejected before the socket is accepted —
  // an unauthenticated client should never get a live WebSocket at all.
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    void resolveUser(request as unknown as Request).then((user) => {
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });
  });

  const broadcast = (): void => {
    const payload = JSON.stringify(buildSnapshot());
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) client.send(payload);
    }
  };

  wss.on('connection', (ws: WebSocket) => {
    // Send current state immediately so the UI isn't blank until something changes.
    ws.send(JSON.stringify(buildSnapshot()));
  });

  session.on('change', broadcast);

  // Read storage once up front so the first snapshot a browser receives already
  // carries it. Without this the panel shows "Reading..." until some unrelated
  // state change happens to trigger a refresh.
  void refreshStorage();

  server.listen(config.port, config.host, () => {
    const publicUrl = webPublicUrl();
    console.log(
      `Web UI listening on ${config.host}:${config.port}` +
        (publicUrl ? ` (public: ${publicUrl})` : ' (WEB_URL not set — /panel disabled)'),
    );
  });

  return server;
}
