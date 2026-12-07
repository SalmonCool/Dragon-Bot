import { randomBytes } from 'node:crypto';
import { readJson, writeJson } from './store.js';

/**
 * Server-side sessions, so access can actually be revoked.
 *
 * The previous design was a signed stateless cookie, which is fine for a single
 * shared password but cannot be withdrawn: removing someone from the allowlist would
 * leave their existing cookie working until it expired. "Manage who is allowed" has
 * to mean something sooner than that, so sessions are looked up and can be deleted.
 *
 * Persisted, so a deploy does not sign everyone out mid-session.
 */

const FILE = 'sessions.json';

/** A D&D session is long; a week avoids re-logins mid-game. */
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredSession {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
}

interface SessionsFile {
  version: 1;
  sessions: StoredSession[];
}

let cache: SessionsFile | undefined;

async function load(): Promise<SessionsFile> {
  cache ??= await readJson<SessionsFile>(FILE, { version: 1, sessions: [] });
  if (!Array.isArray(cache.sessions)) cache = { version: 1, sessions: [] };
  return cache;
}

async function persist(): Promise<void> {
  if (cache) await writeJson(FILE, cache);
}

function prune(data: SessionsFile): boolean {
  const now = Date.now();
  const before = data.sessions.length;
  data.sessions = data.sessions.filter((session) => session.expiresAt > now);
  return data.sessions.length !== before;
}

export async function createSession(userId: string): Promise<string> {
  const data = await load();
  prune(data);

  // 256 bits of randomness, looked up server-side: no signature needed, because
  // the value carries no claims a client could tamper with.
  const id = randomBytes(32).toString('base64url');
  data.sessions.push({
    id,
    userId,
    createdAt: Date.now(),
    expiresAt: Date.now() + TTL_MS,
  });

  await persist();
  return id;
}

export async function getSession(id: string | undefined): Promise<StoredSession | undefined> {
  if (!id) return undefined;

  const data = await load();
  const session = data.sessions.find((candidate) => candidate.id === id);
  if (!session) return undefined;

  if (session.expiresAt <= Date.now()) {
    if (prune(data)) await persist();
    return undefined;
  }

  return session;
}

export async function destroySession(id: string | undefined): Promise<void> {
  if (!id) return;
  const data = await load();
  const before = data.sessions.length;
  data.sessions = data.sessions.filter((session) => session.id !== id);
  if (data.sessions.length !== before) await persist();
}

/** Revokes every session for one user — what makes removing access immediate. */
export async function destroySessionsFor(userId: string): Promise<number> {
  const data = await load();
  const before = data.sessions.length;
  data.sessions = data.sessions.filter((session) => session.userId !== userId);
  const removed = before - data.sessions.length;
  if (removed > 0) await persist();
  return removed;
}

export async function countSessions(): Promise<number> {
  const data = await load();
  prune(data);
  return data.sessions.length;
}
