import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/**
 * Cookie handling, password checking and login rate limiting.
 *
 * The cookie carries an opaque session id, not claims — identity and expiry live in
 * the session store, so access can be revoked. It is still signed: a tampered value
 * is then rejected outright instead of reaching the store, and WEB_SECRET keeps a
 * job.
 */

const COOKIE_NAME = 'dragon_session';

/** Brute-force protection: attempts per IP within the window. */
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

/** Mirrors the session store's TTL, so the cookie and the record expire together. */
const COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

const attempts = new Map<string, { count: number; resetAt: number }>();

export interface AuthConfig {
  password: string;
  secret: string;
}

/**
 * Constant-time comparison. A naive `===` leaks the length of the matching prefix
 * through timing, which is exactly how a shared password gets guessed.
 */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    // Still compare something so the timing doesn't reveal the length.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** Cookie value is `<sessionId>.<hmac>`. */
export function signSessionId(sessionId: string, secret: string): string {
  return `${sessionId}.${sign(sessionId, secret)}`;
}

/** Returns the session id only if the signature holds. */
export function readSessionId(
  request: IncomingMessage,
  secret: string,
): string | undefined {
  const raw = readCookie(request);
  if (!raw) return undefined;

  const separator = raw.lastIndexOf('.');
  if (separator <= 0) return undefined;

  const id = raw.slice(0, separator);
  const signature = raw.slice(separator + 1);

  return safeEqual(signature, sign(id, secret)) ? id : undefined;
}

export function checkPassword(supplied: string, config: AuthConfig): boolean {
  if (config.password.length === 0) return false;
  return safeEqual(supplied, config.password);
}

/** Returns false when the caller has made too many recent failed attempts. */
export function allowAttempt(ip: string): boolean {
  const now = Date.now();
  const record = attempts.get(ip);

  if (!record || now > record.resetAt) {
    attempts.set(ip, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    return true;
  }

  record.count += 1;
  return record.count <= MAX_ATTEMPTS;
}

export function clearAttempts(ip: string): void {
  attempts.delete(ip);
}

export function cookieHeader(value: string, secure: boolean): string {
  const flags = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    // Lax rather than Strict: the OAuth callback is a cross-site navigation back
    // from Discord, and Strict would withhold the cookie on that first request.
    'SameSite=Lax',
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
    // Only set Secure behind HTTPS; on plain-HTTP testing it would be dropped.
    ...(secure ? ['Secure'] : []),
  ];
  return flags.join('; ');
}

export function clearCookieHeader(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** Minimal cookie parser — avoids a dependency for one header. */
function readCookie(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;

  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE_NAME) return rest.join('=');
  }
  return undefined;
}
