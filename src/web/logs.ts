import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Log access for the panel, from two sources.
 *
 * The in-process ring buffer is the primary one: it works on any platform, needs no
 * subprocess or privileges, and captures exactly what this process reported. The
 * journal is the deeper view — it survives restarts and includes systemd's own
 * messages — but only exists on a systemd host.
 */

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogLine {
  at: string;
  level: LogLevel;
  text: string;
}

/** Enough to cover a session's worth of events without unbounded growth. */
const CAPACITY = 500;

const buffer: LogLine[] = [];
let installed = false;

function push(level: LogLevel, args: unknown[]): void {
  const text = args
    .map((value) => {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.stack ?? value.message;
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    })
    .join(' ');

  buffer.push({ at: new Date().toISOString(), level, text });
  if (buffer.length > CAPACITY) buffer.splice(0, buffer.length - CAPACITY);
}

/**
 * Mirrors console output into the buffer.
 *
 * Wraps rather than replaces: everything still reaches stdout, so the journal and
 * `npm run dev` are unaffected. Idempotent, because being called twice would
 * double every line.
 */
export function installLogCapture(): void {
  if (installed) return;
  installed = true;

  const original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };

  console.log = (...args: unknown[]) => {
    push('info', args);
    original.log(...args);
  };
  console.warn = (...args: unknown[]) => {
    push('warn', args);
    original.warn(...args);
  };
  console.error = (...args: unknown[]) => {
    push('error', args);
    original.error(...args);
  };
}

/** Newest last, matching how a log reads. */
export function recentLogs(limit: number): LogLine[] {
  return buffer.slice(-Math.max(1, Math.min(limit, CAPACITY)));
}

/** systemd unit to read. Only used for the journal view. */
function unitName(): string {
  return process.env.LOG_UNIT?.trim() || 'dragon-bot';
}

export class LogsUnavailable extends Error {}

/**
 * Reads the systemd journal for this unit.
 *
 * The service runs as its own user, which journald lets read its own unit's
 * entries — so this needs no elevation.
 */
export async function systemLogs(limit: number): Promise<LogLine[]> {
  const count = Math.max(1, Math.min(limit, 1000));

  try {
    const { stdout } = await run(
      'journalctl',
      ['-u', unitName(), '-n', String(count), '--no-pager', '--output=short-iso'],
      { maxBuffer: 8 * 1024 * 1024 },
    );

    return stdout
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0 && !line.startsWith('-- '))
      .map((line) => {
        // short-iso puts the timestamp first; the rest is host, unit and message.
        const match = /^(\S+)\s+(.*)$/.exec(line);
        const text = match ? match[2]! : line;
        return {
          at: match ? match[1]! : new Date().toISOString(),
          // journald does not carry a level here, so infer from the text — enough
          // to colour the obvious failures.
          level: /\berror\b|failed|exception/i.test(text)
            ? ('error' as LogLevel)
            : /\bwarn/i.test(text)
              ? ('warn' as LogLevel)
              : ('info' as LogLevel),
          text,
        };
      });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LogsUnavailable(
        'journalctl is not available on this host. The application log still works.',
      );
    }
    throw new LogsUnavailable(
      `Could not read the journal: ${(error as Error).message.split('\n')[0] ?? 'unknown error'}`,
    );
  }
}
