import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Small JSON files for panel state: the user allowlist and active sessions.
 *
 * Deliberately not in sounds/, which is audio the user curates and may wipe with
 * /storage purge. Losing the allowlist to a storage cleanup would lock everyone out.
 */
export const DATA_DIR = path.resolve(process.cwd(), 'data');

/** Writes are serialised per file so concurrent requests cannot interleave. */
const chains = new Map<string, Promise<unknown>>();

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(path.join(DATA_DIR, file), 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    // Missing or corrupt: start from the fallback rather than failing to boot. The
    // bootstrap admin list lives in .env, so access is still recoverable.
    return fallback;
  }
}

export function writeJson(file: string, value: unknown): Promise<void> {
  const previous = chains.get(file) ?? Promise.resolve();

  const next = previous.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const target = path.join(DATA_DIR, file);
    // Write-then-rename, so a crash mid-write cannot leave a truncated file that
    // would read back as "no users" and lock everyone out.
    const temporary = `${target}.tmp`;
    await writeFile(temporary, JSON.stringify(value, null, 2), 'utf8');
    const { rename } = await import('node:fs/promises');
    await rename(temporary, target);
  });

  chains.set(file, next.catch(() => undefined));
  return next;
}
