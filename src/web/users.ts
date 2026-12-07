import { readJson, writeJson } from './store.js';

/**
 * Who may use the panel.
 *
 * Access is an explicit allowlist rather than Discord server membership, so someone
 * being in the guild is not enough. To make that usable, an unknown signer-in is
 * recorded as `pending` instead of simply refused — otherwise granting access would
 * mean collecting 18-digit Discord ids by hand before anyone could log in.
 */

const FILE = 'users.json';

export type UserStatus = 'allowed' | 'pending' | 'denied';

export interface PanelUser {
  /** Discord user id (snowflake). */
  id: string;
  /** Refreshed on each login, so the panel shows current names. */
  username: string;
  status: UserStatus;
  admin: boolean;
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  lastSeenAt?: string;
}

interface UsersFile {
  version: 1;
  users: PanelUser[];
}

let cache: UsersFile | undefined;

/**
 * Admins named in the environment are always allowed, whatever the file says.
 *
 * This is the lockout escape hatch: without it, an empty or corrupt users.json
 * would leave nobody able to approve anybody.
 */
function bootstrapAdmins(): string[] {
  return (process.env.WEB_ADMINS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export function isBootstrapAdmin(id: string): boolean {
  return bootstrapAdmins().includes(id);
}

async function load(): Promise<UsersFile> {
  cache ??= await readJson<UsersFile>(FILE, { version: 1, users: [] });
  if (!Array.isArray(cache.users)) cache = { version: 1, users: [] };
  return cache;
}

async function persist(): Promise<void> {
  if (cache) await writeJson(FILE, cache);
}

export async function listUsers(): Promise<PanelUser[]> {
  return [...(await load()).users];
}

export async function findUser(id: string): Promise<PanelUser | undefined> {
  return (await load()).users.find((user) => user.id === id);
}

/** True when this id may use the panel at all. */
export async function isAllowed(id: string): Promise<boolean> {
  if (isBootstrapAdmin(id)) return true;
  return (await findUser(id))?.status === 'allowed';
}

export async function isAdmin(id: string): Promise<boolean> {
  if (isBootstrapAdmin(id)) return true;
  const user = await findUser(id);
  return user?.status === 'allowed' && user.admin === true;
}

/**
 * Records a sign-in. An unknown user becomes a pending request rather than an
 * outright rejection, so an admin can approve them by name.
 */
export async function recordLogin(
  id: string,
  username: string,
): Promise<PanelUser> {
  const data = await load();
  const now = new Date().toISOString();
  let user = data.users.find((candidate) => candidate.id === id);

  if (!user) {
    user = {
      id,
      username,
      // Bootstrap admins are allowed from their first visit; nobody has to approve
      // the person whose job it is to approve people.
      status: isBootstrapAdmin(id) ? 'allowed' : 'pending',
      admin: isBootstrapAdmin(id),
      requestedAt: now,
    };
    data.users.push(user);
  } else {
    user.username = username;
  }

  user.lastSeenAt = now;
  await persist();
  return user;
}

export async function setStatus(
  id: string,
  status: UserStatus,
  decidedBy: string,
): Promise<PanelUser | undefined> {
  const data = await load();
  const user = data.users.find((candidate) => candidate.id === id);
  if (!user) return undefined;

  user.status = status;
  user.decidedAt = new Date().toISOString();
  user.decidedBy = decidedBy;
  await persist();
  return user;
}

export async function setAdmin(
  id: string,
  admin: boolean,
): Promise<PanelUser | undefined> {
  const data = await load();
  const user = data.users.find((candidate) => candidate.id === id);
  if (!user) return undefined;

  user.admin = admin;
  await persist();
  return user;
}

export async function removeUser(id: string): Promise<boolean> {
  const data = await load();
  const before = data.users.length;
  data.users = data.users.filter((user) => user.id !== id);
  if (data.users.length === before) return false;
  await persist();
  return true;
}

/**
 * How many admins would remain if `excluding` were demoted or removed.
 *
 * Used to refuse the action that would leave the panel with no administrator —
 * the one mistake that cannot be undone from inside the panel.
 */
export async function remainingAdmins(excluding: string): Promise<number> {
  const data = await load();
  const fileAdmins = data.users.filter(
    (user) => user.id !== excluding && user.status === 'allowed' && user.admin,
  ).length;
  return fileAdmins + bootstrapAdmins().filter((id) => id !== excluding).length;
}

/**
 * Adds someone directly, skipping the request step.
 *
 * Idempotent: an existing record is flipped to allowed rather than duplicated, so
 * adding a person who had previously been revoked simply restores them.
 */
export async function addAllowed(
  id: string,
  username: string,
  addedBy: string,
): Promise<PanelUser> {
  const data = await load();
  const now = new Date().toISOString();
  let user = data.users.find((candidate) => candidate.id === id);

  if (!user) {
    user = { id, username, status: 'allowed', admin: false, requestedAt: now };
    data.users.push(user);
  } else {
    user.username = username;
    user.status = 'allowed';
  }

  user.decidedAt = now;
  user.decidedBy = addedBy;
  await persist();
  return user;
}
